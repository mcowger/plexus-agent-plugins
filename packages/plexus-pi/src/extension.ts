/**
 * plexus-pi — pi (earendil-works/pi-coding-agent) adapter for Plexus model proxy.
 *
 * Auth: API key is stored by pi's credential store (persisted in auth.json).
 *       It may also be pre-seeded via the PLEXUS_API_KEY env var.
 *
 * Model discovery: pi runs the provider's refreshModels hook in two
 *       phases — a cache-restore phase (allowNetwork: false, read-only
 *       context.stored snapshot) followed by a network phase with the resolved
 *       credential — at startup, after /login, when /model opens, and from
 *       /plexus refresh. Catalog persistence goes through the generation-checked
 *       context.publish() transaction into pi's models-store.json.
 *
 * Commands:
 *   /login plexus       — set base URL and API key using pi's native login UI
 *   /plexus refresh     — re-fetch models from the Plexus endpoint
 *   /plexus status      — show effective configuration and catalog state
 */

import type {
	Api,
	Credential,
	GoogleApiThinkingLevel,
	Model,
	ModelThinkingLevel,
	Provider,
	RefreshModelsContext,
} from "@earendil-works/pi-ai";
// Type-only — erased at runtime, never resolved by the module loader
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ModelRegistry,
	ProviderModelConfig,
} from "@earendil-works/pi-coding-agent";
// Runtime import: pi aliases the package root to its compat entrypoint for
// extensions, and the build keeps this specifier external.
import {
	anthropicMessagesApi,
	createProvider,
	googleGenerativeAIApi,
	openAICompletionsApi,
	openAIResponsesApi,
} from "@earendil-works/pi-ai/compat";
import {
	adjustBaseUrl,
	convertDescriptors,
	fetchPlexusModels,
	isModelSuppressed,
	resolveApiKeyEnvValue,
	resolvePlexusApiKey,
	resolvePlexusIdentityFromChain,
	setPlexusIdentityHeaders,
	type PlexusApiModel,
	type PlexusSessionIdentity,
} from "../../plexus-models/src/index.ts";
import { createPlexusApiKeyAuth } from "./auth.ts";
import { readStoredModelsSync } from "./cache.ts";
import {
	getApiKeyEnvSetting,
	getBaseUrl,
	getBaseUrlResolution,
	getModelsUrl,
	getSuppressedModels,
	resolveApiKey,
	saveBaseUrl,
} from "./config.ts";
import type { ContextPolicy } from "./context-policy.ts";
import { normalizeMalformedFunctionCall } from "./gemini-malformed-retry.ts";
import { log } from "./log.ts";
import {
	readPlexusModelsBlock,
	writePlexusModelsBlock,
} from "./models-file.ts";
import { descriptorToPiModel, MINIMUM_OUTPUT_TOKENS } from "./mapper.ts";
import { createPlexuspiControl } from "./paseo-control/control.ts";
import {
	injectServiceTier,
	type PolicyAdvertisement,
	PolicyController,
	type PolicyHost,
} from "./policy.ts";
import {
	type ServiceTierPolicy,
	ServiceTierPolicySchema,
} from "./service-tiers.ts";
import { type ShortNameEntry, ShortNameEntrySchema } from "./short-names.ts";

const PROVIDER_NAME = "plexus";
const PLACEHOLDER_BASE_URL = "http://localhost/v1";

type StoredContextPolicyMetadata = { policy: ContextPolicy; fetchedAt: number };
type ContextPolicyBearingModel = ProviderModelConfig & {
	plexusContextPolicy?: StoredContextPolicyMetadata;
};
type StoredServiceTiersMetadata = {
	policy?: ServiceTierPolicy;
	fetchedAt: number;
};
type ServiceTierBearingModel = ProviderModelConfig & {
	plexusServiceTiers?: StoredServiceTiersMetadata;
};
type ShortNameBearingModel = ProviderModelConfig & {
	plexusShortName?: string;
};

/**
 * Mutable state of one extension instance (one pi session). Created inside
 * plexusExtension() and passed explicitly, so parent and child sessions in the
 * same process never observe each other's models, controllers, or catalog.
 */
interface PlexusInstanceState {
	models: ProviderModelConfig[];
	catalogSource: "host store" | "live refresh" | "none";
	policy: PolicyController | undefined;
	/** This session's active model, from its own session/model events only. */
	activeModel: Model<Api> | undefined;
	registry: ModelRegistry | undefined;
	/**
	 * Plexus identity for this session, resolved from the session header's
	 * parentSession link on session_start. `undefined` means stamping is off
	 * (no session file yet, e.g. before the first message).
	 */
	identity: PlexusSessionIdentity | undefined;
}

export function enforceMinimumOutputTokens(payload: unknown): unknown {
	if (!payload || typeof payload !== "object" || Array.isArray(payload))
		return payload;

	const next = { ...(payload as Record<string, unknown>) };
	let changed = false;
	for (const field of [
		"max_completion_tokens",
		"max_tokens",
		"max_output_tokens",
	] as const) {
		const value = next[field];
		if (
			typeof value === "number" &&
			Number.isFinite(value) &&
			value < MINIMUM_OUTPUT_TOKENS
		) {
			next[field] = MINIMUM_OUTPUT_TOKENS;
			changed = true;
		}
	}

	for (const configKey of ["generationConfig", "config"] as const) {
		const generationConfig = next[configKey];
		if (
			generationConfig &&
			typeof generationConfig === "object" &&
			!Array.isArray(generationConfig)
		) {
			const maxOutputTokens = (generationConfig as Record<string, unknown>)
				.maxOutputTokens;
			if (
				typeof maxOutputTokens === "number" &&
				Number.isFinite(maxOutputTokens) &&
				maxOutputTokens < MINIMUM_OUTPUT_TOKENS
			) {
				next[configKey] = {
					...(generationConfig as Record<string, unknown>),
					maxOutputTokens: MINIMUM_OUTPUT_TOKENS,
				};
				changed = true;
			}
		}
	}

	return changed ? next : payload;
}

const EXTENDED_THINKING_LEVELS: readonly ModelThinkingLevel[] = [
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
];

const GOOGLE_THINKING_LEVELS: Record<string, GoogleApiThinkingLevel> = {
	minimal: "MINIMAL",
	low: "LOW",
	medium: "MEDIUM",
	high: "HIGH",
};

type GoogleThinkingModel = Pick<
	Model<Api>,
	"id" | "api" | "reasoning" | "thinkingLevelMap"
>;

function getGeminiMajorVersion(modelId: string): number | undefined {
	const match = modelId.toLowerCase().match(/^gemini(?:-live)?-(\d+)/);
	if (!match?.[1]) return undefined;
	return Number.parseInt(match[1], 10);
}

/**
 * Returns whether a Google model uses discrete `thinkingLevel` controls rather
 * than token-based `thinkingBudget`.
 *
 * Pi's built-in `usesGoogleThinkingLevel` only matches `/gemini-3(?:\.\d+)?-(?:pro|flash)/`
 * and `/gemma-?4/`, which misses Gemini 4+ models (e.g. `gemini-4-argon`) and
 * custom model aliases that declare `thinkingLevelMap` overrides.
 */
export function usesGoogleThinkingLevel(model: GoogleThinkingModel): boolean {
	if (
		model.thinkingLevelMap &&
		EXTENDED_THINKING_LEVELS.some(
			(level) =>
				level !== "off" && typeof model.thinkingLevelMap?.[level] === "string",
		)
	) {
		return true;
	}

	const id = model.id.toLowerCase();
	const majorVersion = getGeminiMajorVersion(id);
	return (
		(majorVersion !== undefined && majorVersion >= 3) ||
		id === "gemini-flash-latest" ||
		id === "gemini-flash-lite-latest" ||
		/gemma-?4/.test(id)
	);
}

function getSupportedThinkingLevelsForModel(
	model: GoogleThinkingModel,
): ModelThinkingLevel[] {
	if (!model.reasoning) return ["off"];
	return EXTENDED_THINKING_LEVELS.filter((level) => {
		const mapped = model.thinkingLevelMap?.[level];
		if (mapped === null) return false;
		if (level === "xhigh" || level === "max") return mapped !== undefined;
		return true;
	});
}

function clampModelThinkingLevel(
	model: GoogleThinkingModel,
	level: ModelThinkingLevel,
): ModelThinkingLevel {
	const availableLevels = getSupportedThinkingLevelsForModel(model);
	if (availableLevels.includes(level)) return level;

	const requestedIndex = EXTENDED_THINKING_LEVELS.indexOf(level);
	if (requestedIndex === -1) return availableLevels[0] ?? "off";

	for (let i = requestedIndex; i < EXTENDED_THINKING_LEVELS.length; i++) {
		const candidate = EXTENDED_THINKING_LEVELS[i];
		if (candidate && availableLevels.includes(candidate)) return candidate;
	}
	for (let i = requestedIndex - 1; i >= 0; i--) {
		const candidate = EXTENDED_THINKING_LEVELS[i];
		if (candidate && availableLevels.includes(candidate)) return candidate;
	}
	return availableLevels[0] ?? "off";
}

function toGoogleThinkingLevel(
	model: GoogleThinkingModel,
	level: ModelThinkingLevel,
): GoogleApiThinkingLevel | undefined {
	const clamped = clampModelThinkingLevel(model, level);
	if (clamped === "off") return undefined;
	const mapped = model.thinkingLevelMap?.[clamped];
	const resolved = (typeof mapped === "string" ? mapped : clamped)
		.trim()
		.toLowerCase();
	return GOOGLE_THINKING_LEVELS[resolved];
}

function normalizeThinkingConfigObject(
	thinkingConfig: Record<string, unknown>,
	model: GoogleThinkingModel,
	thinkingLevel: ModelThinkingLevel | undefined,
): Record<string, unknown> {
	if (thinkingConfig.thinkingLevel !== undefined) return thinkingConfig;

	if (thinkingConfig.thinkingBudget === -1) {
		const effectiveLevel =
			thinkingLevel && thinkingLevel !== "off" ? thinkingLevel : "high";
		const googleLevel = toGoogleThinkingLevel(model, effectiveLevel);
		if (!googleLevel) return thinkingConfig;
		const { thinkingBudget: _thinkingBudget, ...rest } = thinkingConfig;
		return {
			...rest,
			thinkingLevel: googleLevel,
		};
	}

	if (thinkingConfig.thinkingBudget === 0) {
		const googleLevel = toGoogleThinkingLevel(model, "off");
		if (!googleLevel) return thinkingConfig;
		const { thinkingBudget: _thinkingBudget, ...rest } = thinkingConfig;
		return {
			...rest,
			thinkingLevel: googleLevel,
		};
	}

	return thinkingConfig;
}

/**
 * Rewrites fallback `thinkingBudget` values (`-1` when enabled, `0` when
 * disabled on models that cannot disable thinking) to discrete `thinkingLevel`
 * values for level-based Google models.
 *
 * Handles both the `@google/genai` SDK `GenerateContentParameters` shape
 * (`payload.config.thinkingConfig`) passed to `before_provider_request` and the
 * raw wire shape (`payload.generationConfig.thinkingConfig`).
 */
export function normalizeGoogleThinkingConfig(
	payload: unknown,
	model: GoogleThinkingModel | undefined,
	thinkingLevel: ModelThinkingLevel | undefined,
): unknown {
	if (!payload || typeof payload !== "object" || Array.isArray(payload))
		return payload;
	if (!model?.reasoning) return payload;
	if (model.api !== "google-generative-ai" && model.api !== "google-vertex")
		return payload;
	if (!usesGoogleThinkingLevel(model)) return payload;

	const next = { ...(payload as Record<string, unknown>) };
	let changed = false;

	for (const configKey of ["config", "generationConfig"] as const) {
		const container = next[configKey];
		if (!container || typeof container !== "object" || Array.isArray(container))
			continue;
		const containerRecord = container as Record<string, unknown>;
		const thinkingConfig = containerRecord.thinkingConfig;
		if (
			!thinkingConfig ||
			typeof thinkingConfig !== "object" ||
			Array.isArray(thinkingConfig)
		) {
			continue;
		}
		const normalized = normalizeThinkingConfigObject(
			thinkingConfig as Record<string, unknown>,
			model,
			thinkingLevel,
		);
		if (normalized !== thinkingConfig) {
			next[configKey] = {
				...containerRecord,
				thinkingConfig: normalized,
			};
			changed = true;
		}
	}

	return changed ? next : payload;
}

function getSessionThinkingLevel(
	pi: ExtensionAPI,
): ModelThinkingLevel | undefined {
	try {
		return pi.getThinkingLevel?.();
	} catch {
		return undefined;
	}
}

/**
 * Host adapter for the session-scoped policy controller. The active model is
 * cached from this session's own event handlers, and the advertisement is read
 * from the committed catalog metadata.
 */
export function createPolicyHost(deps: {
	getActiveModel: () => Model<Api> | undefined;
	getModels: () => readonly ProviderModelConfig[];
	getRegistry: () => ModelRegistry | undefined;
	setModel: (model: Model<Api>) => Promise<boolean>;
	setActiveModel: (model: Model<Api>) => void;
}): PolicyHost {
	return {
		getActiveModel() {
			const model = deps.getActiveModel();
			if (!model || model.provider !== PROVIDER_NAME) return undefined;
			return { provider: model.provider, id: model.id };
		},
		getAdvertisement(model) {
			const entry = deps
				.getModels()
				.find((candidate) => candidate.id === model.id);
			if (!entry) return undefined;
			const context = (entry as ContextPolicyBearingModel).plexusContextPolicy
				?.policy;
			const serviceTier = (entry as ServiceTierBearingModel).plexusServiceTiers
				?.policy;
			if (!context && !serviceTier) return undefined;
			return {
				...(context ? { context } : {}),
				...(serviceTier ? { serviceTier } : {}),
			} satisfies PolicyAdvertisement;
		},
		getCatalogContextWindow(model) {
			return deps.getRegistry()?.find(model.provider, model.id)?.contextWindow;
		},
		hasCatalogContextPolicy() {
			return deps
				.getModels()
				.some(
					(entry) =>
						(entry as ContextPolicyBearingModel).plexusContextPolicy !==
						undefined,
				);
		},
		async applyContextWindow(model, contextWindow) {
			const registry = deps.getRegistry();
			if (!registry) return undefined;
			const canonical = registry.find(model.provider, model.id);
			if (!canonical) return undefined;
			const target = (
				contextWindow === undefined
					? canonical
					: { ...canonical, contextWindow }
			) as Model<Api>;
			const active = deps.getActiveModel();
			if (
				active?.provider === target.provider &&
				active.id === target.id &&
				active.contextWindow === target.contextWindow
			) {
				return target.contextWindow;
			}
			const applied = await deps.setModel(target);
			if (!applied) return undefined;
			deps.setActiveModel(target);
			return target.contextWindow;
		},
	};
}

export default async function plexusExtension(pi: ExtensionAPI): Promise<void> {
	const state: PlexusInstanceState = {
		models: [],
		catalogSource: "none",
		policy: undefined,
		activeModel: undefined,
		registry: undefined,
		identity: undefined,
	};
	const host = createPolicyHost({
		getActiveModel: () => state.activeModel,
		getModels: () => state.models,
		getRegistry: () => state.registry,
		setModel: (model) => pi.setModel(model),
		setActiveModel: (model) => {
			state.activeModel = model;
		},
	});
	const policy = new PolicyController(host);
	state.policy = policy;
	// Inert until an authenticated Plexus root request activates it.
	createPlexuspiControl(pi, { policy, host });
	pi.on("session_shutdown", () => {
		if (state.policy === policy) state.policy = undefined;
	});

	const apiKeySetting = getApiKeyEnvSetting();
	const apiKeyEnvName = apiKeySetting.name;
	const envApiKey = resolveApiKeyEnvValue(
		apiKeySetting,
		process.env[apiKeyEnvName],
	);
	const startupBaseUrl = getBaseUrl();
	const suppressPatterns = getSuppressedModels();

	const storedCatalog = readStoredModelsSync();
	let startupModels = rebaseModels(
		(storedCatalog?.models ?? []).filter(
			(model) =>
				!isModelSuppressed(
					{ id: model.id, name: model.name },
					suppressPatterns,
				),
		),
	);

	state.models = startupModels;
	state.catalogSource = startupModels.length > 0 ? "host store" : "none";
	void policy.reconcile();

	// Track the active model so the policy controller resolves the advertisement
	// and applies the session-scoped context window without an ExtensionContext.
	pi.on("session_start", (_event, ctx) => {
		state.registry = ctx.modelRegistry;
		state.activeModel = ctx.model;
		const header = ctx.sessionManager?.getHeader?.();
		if (header && ctx.sessionManager?.getSessionId) {
			const sessionId = ctx.sessionManager.getSessionId();
			state.identity = resolvePlexusIdentityFromChain(sessionId, (id) =>
				// Only the current session's own header can name its parent;
				// ancestors are opaque to this session.
				id === header.id ? header.parentSession : undefined,
			);
			log("session identity resolved", {
				sessionId,
				root: state.identity?.sessionId,
				agentId: state.identity?.agentId,
				parentSession: header.parentSession,
			});
		}
		void state.policy?.reconcile();
	});
	pi.on("model_select", (event, ctx) => {
		state.registry = ctx.modelRegistry;
		state.activeModel = event.model;
		void state.policy?.reconcile();
	});

	pi.on("before_provider_request", (event, ctx) => {
		if (ctx.model?.provider !== PROVIDER_NAME) return undefined;
		state.activeModel = ctx.model;
		const withTier = injectServiceTier(
			event.payload,
			state.policy?.serviceTierFor(ctx.model),
		);
		const withThinking = normalizeGoogleThinkingConfig(
			withTier,
			ctx.model,
			ctx.thinkingLevel ?? getSessionThinkingLevel(pi),
		);
		const next = enforceMinimumOutputTokens(withThinking);
		return next === event.payload ? undefined : next;
	});

	// The identity rides as headers, not the body: pi's header hook fires for
	// every provider request and Plexus already honors x-plexus-*, so there is
	// no passthrough risk. Scoped to the plexus provider via the active model,
	// which before_provider_request records for this session's own requests.
	pi.on("before_provider_headers", (event, ctx) => {
		if (ctx.model?.provider !== PROVIDER_NAME) return;
		setPlexusIdentityHeaders(event.headers, state.identity);
	});

	log("startup", {
		baseUrl: startupBaseUrl,
		hasEnvApiKey: !!envApiKey,
		hostStoredModelCount: startupModels.length,
	});

	// Retag known transient upstream failures so pi's native agent-turn retry
	// recognizes them. Scoped to this provider's own error turns; pi drops the
	// failed message before retrying, so no visible partial output is duplicated.
	pi.on("message_end", (event) =>
		normalizeMalformedFunctionCall(event.message, PROVIDER_NAME),
	);

	// No stored catalog (first run). pi resolves `--model` and `--list-models`
	// right after the factory settles, before any network refresh, so without
	// rows now a Plexus-only setup exits with `Model "plexus/..." not found`.
	// A login-stored key is unreachable here; an env key is.
	const startupModelsUrl = getModelsUrl();
	if (
		startupModels.length === 0 &&
		envApiKey &&
		startupBaseUrl &&
		startupModelsUrl
	) {
		try {
			const { models: apiModels } = await fetchPlexusModels(
				envApiKey,
				startupModelsUrl,
				STARTUP_BOOTSTRAP_TIMEOUT_MS,
			);
			startupModels = buildPiModels(
				apiModels,
				startupBaseUrl,
				suppressPatterns,
			);
			if (startupModels.length > 0) {
				state.models = startupModels;
				state.catalogSource = "live refresh";
				void policy.reconcile();
			}
			log("startup bootstrap: fetched", { count: startupModels.length });
		} catch (error) {
			log("startup bootstrap: fetch failed", { error: String(error) });
		}
	}

	pi.registerProvider(createPlexusProvider(state, startupBaseUrl));

	// Keep the models.json fallback in step with the catalog this process
	// starts from, so extension-less processes see it without a refresh.
	if (startupModels.length > 0) await syncModelsFile(startupModels);

	// -------------------------------------------------------------------------
	// /plexus command
	// -------------------------------------------------------------------------
	pi.registerCommand("plexus", {
		description:
			"Plexus provider commands: refresh, status (setup: /login plexus)",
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
			];
			return prefix.includes(" ")
				? null
				: subcommands.filter((command) => command.value.startsWith(prefix));
		},
		handler: async (args, ctx) => {
			const sub = args.trim().toLowerCase();
			if (sub === "refresh" || sub === "") return handleRefresh(state, ctx);
			if (sub === "status") return handleStatus(state, ctx);
			ctx.ui.notify(
				`Unknown sub-command: "${args}". Use /login plexus, /plexus refresh, or /plexus status.`,
				"warning",
			);
		},
	});
}

type CatalogModel = ContextPolicyBearingModel &
	ServiceTierBearingModel &
	ShortNameBearingModel;

/**
 * Maps raw Plexus API models to pi model configs and attaches the
 * server-advertised policy extras (context policy, service tiers, short name)
 * that ride along on each model through pi's models-store.json persistence.
 */
function buildPiModels(
	apiModels: PlexusApiModel[],
	baseUrl: string,
	suppress: ReturnType<typeof getSuppressedModels>,
): CatalogModel[] {
	const fetchedAt = Date.now();
	const descriptors = convertDescriptors(apiModels, baseUrl, suppress);
	const piModels = descriptors.map(descriptorToPiModel) as CatalogModel[];
	const byId = new Map(piModels.map((model) => [model.id, model]));
	for (const model of apiModels) {
		const piModel = byId.get(model.id);
		if (!piModel) continue;
		const policy = contextPolicyFromApiModel(model);
		if (policy) piModel.plexusContextPolicy = { policy, fetchedAt };
		piModel.plexusServiceTiers = {
			policy: serviceTierPolicyFromApiModel(model),
			fetchedAt,
		};
		// Reconcile against the raw wire value so the persisted prop is
		// always schema-valid, even if the descriptor path carried something
		// the snapshot schema rejects.
		const shortName = shortNameEntryFromApiModel(model);
		if (shortName) piModel.plexusShortName = shortName.shortName;
		else delete piModel.plexusShortName;
	}
	return piModels;
}

/**
 * Bounds the first-run catalog fetch, which delays startup until the first
 * catalog is available.
 */
const STARTUP_BOOTSTRAP_TIMEOUT_MS = 5_000;

// ---------------------------------------------------------------------------
// Catalog refresh (driven by pi's ModelRuntime)
// ---------------------------------------------------------------------------
function createPlexusProvider(
	state: PlexusInstanceState,
	startupBaseUrl: string | null,
): Provider {
	const base = createProvider({
		id: PROVIDER_NAME,
		name: "Plexus",
		baseUrl: startupBaseUrl ?? PLACEHOLDER_BASE_URL,
		auth: { apiKey: createPlexusApiKeyAuth() },
		models: [],
		api: {
			"openai-completions": openAICompletionsApi(),
			"openai-responses": openAIResponsesApi(),
			"anthropic-messages": anthropicMessagesApi(),
			"google-generative-ai": googleGenerativeAIApi(),
		},
	});
	const current = () => state.models as unknown as readonly Model<Api>[];
	return {
		...base,
		getModels: current,
		getAllModels: current,
		refreshModels: (context) => refreshPlexusModels(state, context),
	};
}

/** Re-points rows at the configured base URL (it may have changed since they were stored). */
function rebaseModels<T extends { api?: string; baseUrl?: string }>(
	models: T[],
): T[] {
	const modelsUrl = getModelsUrl();
	if (!modelsUrl) return models;
	const apiBase = modelsUrl.replace(/\/models$/, "");
	return models.map((model) => {
		if (!model.api) return model;
		const baseUrl = adjustBaseUrl(apiBase, model.api as Api);
		return model.baseUrl === baseUrl ? model : { ...model, baseUrl };
	});
}

/** Mirrors the catalog into models.json; never throws (it is a fallback). */
async function syncModelsFile(
	models: readonly ProviderModelConfig[],
): Promise<void> {
	const modelsUrl = getModelsUrl();
	if (!modelsUrl || models.length === 0) return;
	try {
		const result = await writePlexusModelsBlock({
			baseUrl: modelsUrl.replace(/\/models$/, ""),
			apiKeyEnv: getApiKeyEnvSetting().name,
			models,
		});
		if (result === "written") {
			log("models.json fallback written", { count: models.length });
		}
	} catch (error) {
		log("models.json fallback not written", { error: String(error) });
	}
}

async function refreshPlexusModels(
	state: PlexusInstanceState,
	context: RefreshModelsContext,
): Promise<void> {
	const baseUrl = getBaseUrl();
	const modelsUrl = getModelsUrl();
	const setting = getApiKeyEnvSetting();
	const apiKey = resolvePlexusApiKey(
		setting,
		process.env[setting.name],
		credentialApiKey(context.credential),
	);
	const suppress = getSuppressedModels();

	if (!context.allowNetwork || !apiKey || !modelsUrl || !baseUrl) {
		// Prefer models fetched earlier this session; they are always at least
		// as fresh as the store. Persist them for future offline sessions.
		if (state.models.length > 0) {
			const filteredCurrent = state.models.filter(
				(m) => !isModelSuppressed({ id: m.id, name: m.name }, suppress),
			);
			await context.publish({
				persist: {
					models: filteredCurrent as unknown as Model<Api>[],
					checkedAt: Date.now(),
				},
				update: () => {
					state.models = filteredCurrent;
					void state.policy?.reconcile();
				},
			});
			return;
		}
		if (await restoreStoredModels(state, context)) return;
		if (!context.allowNetwork) return;
		throw new Error(
			!modelsUrl || !baseUrl
				? "Plexus base URL not configured. Run /login plexus first."
				: "No Plexus API key configured. Run /login plexus first.",
		);
	}

	try {
		const { models: apiModels } = await fetchPlexusModels(
			apiKey,
			modelsUrl,
			undefined,
			undefined,
			context.signal,
		);
		const piModels = buildPiModels(apiModels, baseUrl, suppress);

		// pi publishes the update in memory but does not persist it —
		// persistence is provider-owned via generation-checked publish().
		const published = await context.publish({
			persist: {
				models: piModels as unknown as Model<Api>[],
				checkedAt: Date.now(),
			},
			update: () => {
				state.models = piModels;
				state.catalogSource = "live refresh";
				void state.policy?.reconcile();
			},
		});
		if (!published) {
			log("refreshModels: publication superseded by a newer refresh", {});
			return;
		}

		await syncModelsFile(piModels);
		log("refreshModels: fetched", { count: piModels.length });
	} catch (error) {
		log("refreshModels: fetch failed", { error: String(error) });
		throw error;
	}
}

async function restoreStoredModels(
	state: PlexusInstanceState,
	context: RefreshModelsContext,
): Promise<boolean> {
	const stored = context.stored;
	if (!stored || stored.models.length === 0) return false;
	const suppress = getSuppressedModels();
	const models = rebaseModels(
		(stored.models as unknown as ProviderModelConfig[]).filter(
			(m) => !isModelSuppressed({ id: m.id, name: m.name }, suppress),
		),
	);
	// Nothing new to persist (the snapshot came from the store); only adopt it
	// as our in-memory list, generation-checked so a newer refresh wins.
	await context.publish({
		update: () => {
			state.models = models;
			state.catalogSource = "host store";
			void state.policy?.reconcile();
		},
	});
	log("refreshModels: restored from store", { count: models.length });
	return true;
}

export function contextPolicyFromApiModel(
	model: PlexusApiModel,
): ContextPolicy | undefined {
	const maxContextTokens = model.context_length;
	const pricingThresholdInputTokens =
		model.pricing?.tiers?.[0]?.input_tokens_above;
	if (
		typeof maxContextTokens !== "number" ||
		!Number.isSafeInteger(maxContextTokens) ||
		maxContextTokens <= 0 ||
		typeof pricingThresholdInputTokens !== "number" ||
		!Number.isSafeInteger(pricingThresholdInputTokens) ||
		pricingThresholdInputTokens <= 0 ||
		pricingThresholdInputTokens > maxContextTokens
	)
		return undefined;
	return {
		provider: PROVIDER_NAME,
		modelId: model.id,
		maxContextTokens,
		shortContextBudgetTokens: pricingThresholdInputTokens,
		pricingThresholdInputTokens,
	};
}

export function serviceTierPolicyFromApiModel(
	model: PlexusApiModel,
): ServiceTierPolicy | undefined {
	const serviceTiers = (model as PlexusApiModel & { service_tiers?: unknown })
		.service_tiers;
	if (!Array.isArray(serviceTiers) || serviceTiers.length === 0)
		return undefined;
	const candidate = {
		provider: PROVIDER_NAME,
		modelId: model.id,
		serviceTiers,
	};
	const parsed = ServiceTierPolicySchema.safeParse(candidate);
	return parsed.success ? parsed.data : undefined;
}

export function shortNameEntryFromApiModel(
	model: PlexusApiModel,
): ShortNameEntry | undefined {
	const shortName =
		typeof model.short_name === "string" ? model.short_name.trim() : "";
	if (!shortName) return undefined;
	const parsed = ShortNameEntrySchema.safeParse({
		provider: PROVIDER_NAME,
		modelId: model.id,
		shortName,
	});
	return parsed.success ? parsed.data : undefined;
}

function credentialApiKey(
	credential: Credential | undefined,
): string | undefined {
	return credential?.type === "api_key"
		? credential.key || undefined
		: undefined;
}

// ---------------------------------------------------------------------------
// Refresh command handler
// ---------------------------------------------------------------------------
async function handleRefresh(
	state: PlexusInstanceState,
	ctx: ExtensionCommandContext,
): Promise<void> {
	let apiKey: string | undefined;
	try {
		apiKey = await ctx.modelRegistry.getApiKeyForProvider(PROVIDER_NAME);
	} catch (error) {
		ctx.ui.notify(
			`Plexus API key resolution failed: ${error instanceof Error ? error.message : String(error)}`,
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
	// Scope the refresh to Plexus and bypass pi's freshness checks; the result
	// surfaces per-provider errors and cancellation that a bare refresh() drops.
	const result = await ctx.modelRegistry.refresh({
		providers: [PROVIDER_NAME],
		force: true,
	});
	if (result.aborted) {
		ctx.ui.notify("Plexus model refresh was cancelled.", "warning");
		return;
	}
	const refreshError = result.errors.get(PROVIDER_NAME);
	if (refreshError) {
		ctx.ui.notify(
			`Plexus model refresh failed: ${refreshError.message}`,
			"error",
		);
		return;
	}
	ctx.ui.notify(
		state.models.length > 0
			? `Refreshed ${state.models.length} Plexus models`
			: "Refresh finished but no Plexus models are available. Check the Plexus server and /login plexus.",
		state.models.length > 0 ? "info" : "warning",
	);
}

function fallbackStatus(ctx: ExtensionCommandContext): string {
	const error = ctx.modelRegistry.getError();
	if (error?.includes("models.json")) {
		return `models.json is invalid, so pi ignores it: ${error.split("\n")[0]}`;
	}
	const block = readPlexusModelsBlock();
	const count = Array.isArray(block?.models) ? block.models.length : 0;
	return block ? `${count} models in models.json` : "not written yet";
}

async function handleStatus(
	state: PlexusInstanceState,
	ctx: ExtensionCommandContext,
): Promise<void> {
	const baseUrl = getBaseUrlResolution();
	const apiKeyEnvName = getApiKeyEnvSetting().name;
	const apiKey = await ctx.modelRegistry
		.getApiKeyForProvider(PROVIDER_NAME)
		.catch(() => undefined);
	const effectiveApiKey = resolveApiKey(apiKey);
	ctx.ui.notify(
		[
			`Plexus base URL: ${baseUrl.baseUrl ?? "not configured"} (${baseUrl.source})`,
			`API key: ${effectiveApiKey ? `${apiKeyEnvName} or host credential` : "not configured"}`,
			`Catalog: ${state.models.length} models (${state.catalogSource})`,
			`models.json fallback (--no-extensions): ${fallbackStatus(ctx)}`,
			"Default model: managed by Pi. Use /model and save the selection there.",
		].join("\n"),
		"info",
	);
}
