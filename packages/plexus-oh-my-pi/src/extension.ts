/**
 * plexus-oh-my-pi — Oh My Pi (can1357/oh-my-pi) adapter for the Plexus model proxy.
 *
 * Oh My Pi is a fork of pi (earendil-works/pi-coding-agent) and ships a
 * compatibility shim for legacy pi extensions, but its extension surface has
 * diverged in ways that matter here:
 *   - Runtime packages are published as @oh-my-pi/pi-coding-agent /
 *     @oh-my-pi/pi-ai instead of @earendil-works/*.
 *   - The package.json extension manifest field is `omp` (with `pi` only
 *     honored as a legacy fallback).
 *   - The built-in model registry moved to a dedicated @oh-my-pi/pi-catalog
 *     package (getBundledModel) instead of @earendil-works/pi-ai/compat
 *     (getModel).
 *   - Per-model `thinkingLevelMap` was replaced by a structured `thinking`
 *     config (see mapper.ts).
 * This package is intentionally separate from plexus-pi so each adapter can
 * track its own host's API without one host's fork drifting the other.
 *
 * Auth: API key is stored by Oh My Pi's authStorage (persisted in agent.db).
 *       It may also be pre-seeded via the PLEXUS_API_KEY env var, or an
 *       explicitly configured `apiKeyEnv` name (see config.ts).
 *
 * Commands:
 *   /login plexus   — set base URL and API key using Oh My Pi's native login UI
 *   /plexus refresh — re-fetch models from the Plexus endpoint
 *   /plexus status  — show effective configuration and catalog state
 */

import type { Api, Model, OAuthLoginCallbacks } from "@oh-my-pi/pi-ai";
// Type-only — erased at runtime, never resolved by the module loader
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	ProviderConfig,
	ProviderModelConfig,
	ReadonlySessionManager,
} from "@oh-my-pi/pi-coding-agent";
import type { PlexusSessionIdentity } from "./session-identity.ts";
import {
	convertDescriptors,
	convertToDescriptor,
	type PlexusApiModel,
	fetchPlexusModels,
} from "../../plexus-models/src/index.ts";
import { filterSuppressedModels } from "../../plexus-models/src/convert.ts";
import {
	getApiKeyEnvName,
	getBaseUrl,
	getBaseUrlResolution,
	getEnvApiKey,
	getModelsUrl,
	getSuppressedModels,
	getUseShortNames,
	resolveApiKey,
	resolveExplicitApiKey,
	saveBaseUrl,
	saveUseShortNames,
} from "./config.ts";
import { log } from "./log.ts";
import { descriptorToOhMyPiModel } from "./mapper.ts";
import { normalizeProviderConnectionClosed } from "./provider-connection-retry.ts";
import {
	resolvePlexusIdentity,
	stampPayload,
	stampableApi,
} from "./session-identity.ts";

const PROVIDER_NAME = "plexus";
export function getProviderApiKeyConfig(): Pick<
	ProviderConfig,
	"apiKey" | "authHeader"
> {
	// An explicit apiKeyEnv is authoritative and throws when its variable is
	// missing or empty; the default PLEXUS_API_KEY is an optional override.
	// OMP resolves provider env references through Bun.env and treats an unknown
	// name as a literal key, so only register a name that actually resolves.
	const envName = getApiKeyEnvName();
	const envValue = resolveApiKey(undefined);
	return envValue ? { apiKey: envName, authHeader: true } : {};
}
let currentModels: readonly ProviderModelConfig[] = [];
let catalogSource: "live refresh" | "none" = "none";
/**
 * Identity of the session that last started, refreshed on every session_start
 * (omp fires one per session, including sub-agent sessions, which each load
 * the extension). `undefined` means stamping is off for this process.
 */
let sessionIdentity: PlexusSessionIdentity | undefined;
let identitySessionId: string | undefined;

function rememberSessionIdentity(sessionManager: ReadonlySessionManager): void {
	const sessionId = sessionManager.getSessionId();
	if (sessionId === identitySessionId) return;
	identitySessionId = sessionId;
	sessionIdentity = resolvePlexusIdentity(sessionManager);
	const { sessionId: root, agentId } = sessionIdentity ?? {};
	log("session identity resolved", {
		sessionId,
		root,
		agentId,
		sessionFile: sessionManager.getSessionFile(),
	});
}

export default function plexusExtension(pi: ExtensionAPI): void {
	// -------------------------------------------------------------------------
	// Startup: OMP owns model-cache persistence. This extension only registers
	// the provider and refreshes the dynamic Plexus catalog when auth is ready.
	// -------------------------------------------------------------------------
	const startupBaseUrl = getBaseUrl();
	const apiKeyConfig = getProviderApiKeyConfig();

	log("startup", { catalogSource, startupBaseUrl });

	pi.registerProvider(PROVIDER_NAME, {
		api: "openai-completions" as Api,
		...apiKeyConfig,
		// Each model carries its own dialect-specific URL. A provider-level URL
		// would override the root URL needed by the System One judge transport.
		fetchDynamicModels: fetchPlexusModelConfigs,
		// OMP treats apiKey as a fallback when oauth is present. Environment
		// overrides must own request auth, not just the Authorization header.
		...(apiKeyConfig.apiKey ? {} : { oauth: createPlexusLoginProvider(pi) }),
	});

	// Retag the Plexus proxy's otherwise-unclassified closed-connection error so
	// OMP's native turn recovery retries it using its configured retry budget.
	pi.on("message_end", (event) => {
		normalizeProviderConnectionClosed(event.message, PROVIDER_NAME);
	});

	// -------------------------------------------------------------------------
	// Session identity: stamp the root conversation and this agent's own id
	// into every Plexus request so sub-agents group under one session.
	// -------------------------------------------------------------------------
	pi.on("before_provider_request", (event, ctx) => {
		rememberSessionIdentity(ctx.sessionManager);
		const identity = sessionIdentity;
		if (!identity) return;
		if (!stampableApi(ctx.model)) {
			log(
				"before_provider_request: unstamped, payload hook not fired for api",
				{
					api: ctx.model?.api,
				},
			);
			return;
		}
		return stampPayload(event.payload, identity);
	});

	// -------------------------------------------------------------------------
	// session_start: live-refresh models using the stored API key.
	// -------------------------------------------------------------------------

	pi.on("session_start", async (_event, ctx) => {
		rememberSessionIdentity(ctx.sessionManager);
		let apiKey: string | null;
		try {
			apiKey = resolveApiKey(
				await ctx.modelRegistry.authStorage.getApiKey(PROVIDER_NAME),
			);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			log("session_start: api key resolution failed", { error: message });
			ctx.ui.notify(message, "error");
			return;
		}
		const baseUrl = getBaseUrl();

		log("session_start", { hasApiKey: !!apiKey, baseUrl });

		if (!apiKey || !baseUrl) {
			log("session_start: no auth configured, skipping refresh");
			return;
		}

		await doRefresh(pi, apiKey, ctx);
	});

	// -------------------------------------------------------------------------
	// /plexus command
	// -------------------------------------------------------------------------
	pi.registerCommand("plexus", {
		description:
			"Plexus provider commands: refresh, status, short-names (setup: /login plexus)",
		getArgumentCompletions: (prefix) => {
			const subcommands = [
				{
					value: "refresh",
					label: "refresh",
					description: "Refresh Plexus models from the API",
				},
				{
					value: "status",
					label: "status",
					description: "Show Plexus configuration and catalog status",
				},
				{
					value: "short-names",
					label: "short-names",
					description: "Toggle short model names (on|off, default toggle)",
				},
			];
			if (prefix.startsWith("short-names ")) {
				const arg = prefix.slice("short-names ".length);
				return ["on", "off"]
					.filter((value) => value.startsWith(arg))
					.map((value) => ({
						value: `short-names ${value}`,
						label: value,
						description: `Turn short names ${value}`,
					}));
			}
			return prefix.includes(" ")
				? null
				: subcommands.filter((command) => command.value.startsWith(prefix));
		},
		handler: async (args, ctx) => {
			const sub = args.trim().toLowerCase();
			if (sub === "refresh" || sub === "") return handleRefresh(pi, ctx);
			if (sub === "status") return handleStatus(ctx);
			const shortNames = /^short-names(?:\s+(on|off))?$/.exec(sub);
			if (shortNames) return handleShortNames(pi, ctx, shortNames[1] ?? "");
			ctx.ui.notify(
				`Unknown sub-command: "${args}". Use /login plexus, /plexus refresh, /plexus status, or /plexus short-names [on|off].`,
				"warning",
			);
		},
	});
}

function createPlexusLoginProvider(
	pi: ExtensionAPI,
): NonNullable<ProviderConfig["oauth"]> {
	return {
		name: "Plexus",
		async login(callbacks: OAuthLoginCallbacks): Promise<string> {
			const baseUrl = (
				await callbacks.onPrompt({
					message: "Plexus base URL",
					placeholder: "https://plexus.example.com",
				})
			).trim();
			if (!baseUrl) throw new Error("Plexus base URL is required.");

			const apiKey = (
				await callbacks.onPrompt({ message: "Plexus API key" })
			).trim();
			if (!apiKey) throw new Error("Plexus API key is required.");

			await saveBaseUrl(baseUrl);
			callbacks.onProgress?.("Refreshing Plexus models...");
			await doRefresh(pi, apiKey, null);

			return apiKey;
		},
	};
}

// ---------------------------------------------------------------------------
// Refresh command handler
// ---------------------------------------------------------------------------
async function handleRefresh(
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
): Promise<void> {
	let apiKey: string | null;
	try {
		apiKey = resolveApiKey(
			await ctx.modelRegistry.authStorage.getApiKey(PROVIDER_NAME),
		);
	} catch (error) {
		ctx.ui.notify(
			error instanceof Error ? error.message : String(error),
			"error",
		);
		return;
	}
	if (!apiKey) {
		ctx.ui.notify(
			"No Plexus API key configured. Run /login plexus first.",
			"error",
		);
		return;
	}
	ctx.ui.notify("Refreshing Plexus models…", "info");
	await doRefresh(pi, apiKey, ctx);
}

async function handleShortNames(
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
	arg: string,
): Promise<void> {
	const next = arg === "" ? !getUseShortNames() : arg === "on";
	try {
		await saveUseShortNames(next);
	} catch (error) {
		ctx.ui.notify(
			`Failed to save useShortNames: ${error instanceof Error ? error.message : String(error)}`,
			"error",
		);
		return;
	}
	ctx.ui.notify(`Plexus short names: ${next ? "on" : "off"}`, "info");
	await handleRefresh(pi, ctx);
}

async function handleStatus(ctx: ExtensionCommandContext): Promise<void> {
	const baseUrl = getBaseUrlResolution();
	const apiKey = await ctx.modelRegistry.authStorage.getApiKey(PROVIDER_NAME);
	ctx.ui.notify(
		[
			`Plexus base URL: ${baseUrl.baseUrl ?? "not configured"} (${baseUrl.source})`,
			`API key: ${describeApiKey(apiKey)}`,
			`Catalog: ${currentModels.length} models (${catalogSource})`,
			`Short names: ${getUseShortNames() ? "on" : "off"}`,
			"Default model: managed by OMP. Use /model or /models to save the selection there.",
		].join("\n"),
		"info",
	);
}

function describeApiKey(savedApiKey: string | undefined): string {
	try {
		const envName = getApiKeyEnvName();
		if (resolveExplicitApiKey() !== undefined) return `${envName} (apiKeyEnv)`;
		if (getEnvApiKey()) return `${envName} (overrides host credential)`;
		return savedApiKey ? "host credential" : "not configured";
	} catch (error) {
		return `invalid apiKeyEnv configuration (${error instanceof Error ? error.message : String(error)})`;
	}
}

// ---------------------------------------------------------------------------
// Core refresh logic
// ---------------------------------------------------------------------------
function mapPlexusModels(
	apiModels: PlexusApiModel[],
	baseUrl: string,
): ProviderModelConfig[] {
	const suppress = getSuppressedModels();
	const mapOptions = { useShortNames: getUseShortNames() };
	const chat = convertDescriptors(apiModels, baseUrl, suppress).map(
		(descriptor) => descriptorToOhMyPiModel(descriptor, mapOptions),
	);
	const judges = filterSuppressedModels(
		apiModels.filter((model) => model.id && model.type === "decisions"),
		suppress,
	).map((model) => ({
		...descriptorToOhMyPiModel(convertToDescriptor(model, baseUrl)),
		api: "typesafe" as Api,
		kind: "judge" as const,
		baseUrl: baseUrl.replace(/\/v1\/?$/, ""),
		reasoning: false,
	}));
	return [...chat, ...judges];
}

async function fetchPlexusModelConfigs(
	apiKey: string | undefined,
): Promise<readonly ProviderModelConfig[]> {
	const key = resolveApiKey(apiKey);
	const modelsUrl = getModelsUrl();
	const baseUrl = getBaseUrl();
	if (!key || !modelsUrl || !baseUrl) return [];
	const { models: apiModels } = await fetchPlexusModels(key, modelsUrl);
	const models = mapPlexusModels(apiModels, baseUrl);
	currentModels = [...models];
	catalogSource = "live refresh";
	return models;
}

async function doRefresh(
	pi: ExtensionAPI,
	apiKey: string,
	ctx: ExtensionContext | null,
): Promise<void> {
	const modelsUrl = getModelsUrl();
	const baseUrl = getBaseUrl();

	if (!modelsUrl || !baseUrl) {
		if (ctx)
			ctx.ui.notify(
				"Plexus base URL not configured. Run /login plexus first.",
				"warning",
			);
		log("doRefresh: no base URL configured");
		return;
	}

	try {
		const resolvedApiKey = resolveApiKey(apiKey);
		if (!resolvedApiKey) {
			if (ctx)
				ctx.ui.notify(
					"No Plexus API key configured. Run /login plexus first.",
					"warning",
				);
			log("doRefresh: no API key configured");
			return;
		}
		const { models: apiModels } = await fetchPlexusModels(
			resolvedApiKey,
			modelsUrl,
		);

		const ohMyPiModels = mapPlexusModels(apiModels, baseUrl);

		currentModels = ohMyPiModels;
		catalogSource = "live refresh";
		// Feed the already-fetched snapshot to OMP's discovery transaction once.
		// Re-registering static models alone leaves the previous dynamic catalog
		// and its cache authoritative over those models.
		let pendingModels: ProviderModelConfig[] | undefined = ohMyPiModels;
		// Drop earlier static overlays, including when the new catalog is empty.
		if (ctx) pi.unregisterProvider(PROVIDER_NAME);
		const apiKeyConfig = getProviderApiKeyConfig();
		pi.registerProvider(PROVIDER_NAME, {
			api: "openai-completions" as Api,
			...apiKeyConfig,
			fetchDynamicModels: async (key) => {
				if (pendingModels !== undefined) {
					const models = pendingModels;
					pendingModels = undefined;
					return models;
				}
				return fetchPlexusModelConfigs(key);
			},
			...(apiKeyConfig.apiKey ? {} : { oauth: createPlexusLoginProvider(pi) }),
		});
		if (ctx) {
			await ctx.modelRegistry.refreshProvider(PROVIDER_NAME, "online");
			const selected = ctx.model;
			if (selected?.provider === PROVIDER_NAME) {
				const updated = ctx.modelRegistry.find(PROVIDER_NAME, selected.id);
				if (updated) {
					if (!(await pi.setModel(updated))) {
						throw new Error("Unable to update the selected Plexus model");
					}
				}
			}
		}

		log("doRefresh: registered", { count: ohMyPiModels.length });
		if (ctx)
			ctx.ui.notify(`Refreshed ${ohMyPiModels.length} Plexus models`, "info");
	} catch (error) {
		log("doRefresh: failed", { error: String(error) });
		if (ctx) {
			ctx.ui.notify(
				`Refresh failed: ${error instanceof Error ? error.message : String(error)}`,
				"error",
			);
		}
	}
}
