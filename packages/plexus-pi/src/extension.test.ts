import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import type {
	ExtensionAPI,
	ModelRegistry,
	ProviderModelConfig,
} from "@earendil-works/pi-coding-agent";
import { resetConfigCache } from "./config.ts";
import plexusExtension, {
	contextPolicyFromApiModel,
	createPolicyHost,
	enforceMinimumOutputTokens,
	normalizeGoogleThinkingConfig,
	usesGoogleThinkingLevel,
} from "./extension.ts";
import { MINIMUM_OUTPUT_TOKENS } from "./mapper.ts";

describe("contextPolicyFromApiModel", () => {
	test("uses context_length as total route capacity and the first tier boundary as short budget", () => {
		expect(
			contextPolicyFromApiModel({
				id: "exact-id",
				context_length: 1_048_576,
				pricing: { tiers: [{ input_tokens_above: 200_000 }] },
			}),
		).toEqual({
			provider: "plexus",
			modelId: "exact-id",
			maxContextTokens: 1_048_576,
			shortContextBudgetTokens: 200_000,
			pricingThresholdInputTokens: 200_000,
		});
	});

	test("omits policies when either limit is unknown or inconsistent", () => {
		expect(
			contextPolicyFromApiModel({ id: "no-tier", context_length: 100 }),
		).toBeUndefined();
		expect(
			contextPolicyFromApiModel({
				id: "no-context",
				pricing: { tiers: [{ input_tokens_above: 50 }] },
			}),
		).toBeUndefined();
		expect(
			contextPolicyFromApiModel({
				id: "too-large-tier",
				context_length: 100,
				pricing: { tiers: [{ input_tokens_above: 101 }] },
			}),
		).toBeUndefined();
	});
});

describe("enforceMinimumOutputTokens", () => {
	test("raises a context-clamped OpenAI completion limit", () => {
		expect(enforceMinimumOutputTokens({ max_completion_tokens: 1 })).toEqual({
			max_completion_tokens: MINIMUM_OUTPUT_TOKENS,
		});
	});

	test("raises output limits for each supported payload shape", () => {
		expect(enforceMinimumOutputTokens({ max_tokens: 1 })).toEqual({
			max_tokens: MINIMUM_OUTPUT_TOKENS,
		});
		expect(enforceMinimumOutputTokens({ max_output_tokens: 1 })).toEqual({
			max_output_tokens: MINIMUM_OUTPUT_TOKENS,
		});
		expect(
			enforceMinimumOutputTokens({ generationConfig: { maxOutputTokens: 1 } }),
		).toEqual({
			generationConfig: { maxOutputTokens: MINIMUM_OUTPUT_TOKENS },
		});
		expect(
			enforceMinimumOutputTokens({ config: { maxOutputTokens: 1 } }),
		).toEqual({
			config: { maxOutputTokens: MINIMUM_OUTPUT_TOKENS },
		});
	});
});

describe("normalizeGoogleThinkingConfig", () => {
	const argonModel = {
		id: "gemini-4-argon",
		api: "google-generative-ai" as Api,
		reasoning: true,
		thinkingLevelMap: {
			off: null,
			minimal: null,
			low: "low",
			medium: "medium",
			high: "high",
			xhigh: null,
			max: null,
		},
	};

	test("detects level-based Gemini 3+, Gemini 4+, Gemma 4, and mapped models", () => {
		expect(usesGoogleThinkingLevel(argonModel)).toBe(true);
		expect(
			usesGoogleThinkingLevel({
				id: "gemini-4-argon",
				api: "google-generative-ai",
				reasoning: true,
			}),
		).toBe(true);
		expect(
			usesGoogleThinkingLevel({
				id: "custom-google-alias",
				api: "google-generative-ai",
				reasoning: true,
				thinkingLevelMap: { low: "low", high: "high" },
			}),
		).toBe(true);
		expect(
			usesGoogleThinkingLevel({
				id: "gemini-2.5-pro",
				api: "google-generative-ai",
				reasoning: true,
			}),
		).toBe(false);
	});

	test("rewrites thinkingBudget: -1 to thinkingLevel for SDK config and wire generationConfig", () => {
		expect(
			normalizeGoogleThinkingConfig(
				{
					model: "gemini-4-argon",
					config: {
						maxOutputTokens: 980_005,
						thinkingConfig: { includeThoughts: true, thinkingBudget: -1 },
					},
				},
				argonModel,
				"high",
			),
		).toEqual({
			model: "gemini-4-argon",
			config: {
				maxOutputTokens: 980_005,
				thinkingConfig: { includeThoughts: true, thinkingLevel: "HIGH" },
			},
		});

		expect(
			normalizeGoogleThinkingConfig(
				{
					generationConfig: {
						maxOutputTokens: 980_005,
						thinkingConfig: { includeThoughts: true, thinkingBudget: -1 },
					},
				},
				argonModel,
				"medium",
			),
		).toEqual({
			generationConfig: {
				maxOutputTokens: 980_005,
				thinkingConfig: { includeThoughts: true, thinkingLevel: "MEDIUM" },
			},
		});
	});

	test("clamps unsupported thinking levels and rewrites disabled thinkingBudget: 0 when off is unsupported", () => {
		expect(
			normalizeGoogleThinkingConfig(
				{
					config: {
						thinkingConfig: { includeThoughts: true, thinkingBudget: -1 },
					},
				},
				argonModel,
				"minimal",
			),
		).toEqual({
			config: {
				thinkingConfig: { includeThoughts: true, thinkingLevel: "LOW" },
			},
		});

		expect(
			normalizeGoogleThinkingConfig(
				{
					config: {
						thinkingConfig: { thinkingBudget: 0 },
					},
				},
				argonModel,
				"off",
			),
		).toEqual({
			config: {
				thinkingConfig: { thinkingLevel: "LOW" },
			},
		});
	});

	test("leaves already-resolved thinkingLevel, positive budgets, and Gemini 2.5 models untouched", () => {
		const alreadyResolved = {
			config: {
				thinkingConfig: { includeThoughts: true, thinkingLevel: "HIGH" },
			},
		};
		expect(
			normalizeGoogleThinkingConfig(alreadyResolved, argonModel, "high"),
		).toBe(alreadyResolved);

		const customBudget = {
			config: {
				thinkingConfig: { includeThoughts: true, thinkingBudget: 2048 },
			},
		};
		expect(
			normalizeGoogleThinkingConfig(customBudget, argonModel, "high"),
		).toBe(customBudget);

		const gemini25Payload = {
			config: {
				thinkingConfig: { includeThoughts: true, thinkingBudget: -1 },
			},
		};
		expect(
			normalizeGoogleThinkingConfig(
				gemini25Payload,
				{
					id: "gemini-2.5-flash",
					api: "google-generative-ai",
					reasoning: true,
				},
				"high",
			),
		).toBe(gemini25Payload);
	});
});

function policyModel(id: string, contextWindow: number): Model<Api> {
	return { provider: "plexus", id, contextWindow } as unknown as Model<Api>;
}

function policyEntry(id: string): ProviderModelConfig {
	return {
		id,
		name: id,
		provider: "plexus",
		plexusContextPolicy: {
			policy: {
				provider: "plexus",
				modelId: id,
				maxContextTokens: 1_000,
				shortContextBudgetTokens: 200,
			},
			fetchedAt: 1,
		},
		plexusServiceTiers: {
			policy: {
				provider: "plexus",
				modelId: id,
				serviceTiers: ["standard", "priority"],
			},
			fetchedAt: 1,
		},
	} as unknown as ProviderModelConfig;
}

describe("createPolicyHost", () => {
	test("resolves the committed advertisement and ignores non-plexus models", () => {
		const host = createPolicyHost({
			getActiveModel: () => policyModel("m1", 1_000),
			getModels: () => [policyEntry("m1")],
			getRegistry: () => undefined,
			setModel: async () => false,
			setActiveModel: () => {},
		});
		expect(host.getActiveModel()).toEqual({ provider: "plexus", id: "m1" });
		expect(
			host.getAdvertisement({ provider: "plexus", id: "m1" }),
		).toMatchObject({
			context: { maxContextTokens: 1_000, shortContextBudgetTokens: 200 },
			serviceTier: { serviceTiers: ["standard", "priority"] },
		});
		expect(
			host.getAdvertisement({ provider: "plexus", id: "missing" }),
		).toBeUndefined();

		const nonPlexus = createPolicyHost({
			getActiveModel: () =>
				({
					provider: "openai",
					id: "gpt",
					contextWindow: 1,
				}) as unknown as Model<Api>,
			getModels: () => [policyEntry("m1")],
			getRegistry: () => undefined,
			setModel: async () => false,
			setActiveModel: () => {},
		});
		expect(nonPlexus.getActiveModel()).toBeUndefined();
	});

	test("applies a session-scoped context window and restores the catalog model", async () => {
		const applied: Array<Record<string, unknown>> = [];
		let active: Model<Api> | undefined = policyModel("m1", 1_000);
		let canonical = policyModel("m1", 1_000);
		const registry = {
			find: () => canonical,
		} as unknown as ModelRegistry;
		const host = createPolicyHost({
			getActiveModel: () => active,
			getModels: () => [policyEntry("m1")],
			getRegistry: () => registry,
			setModel: async (model) => {
				applied.push(model as unknown as Record<string, unknown>);
				return true;
			},
			setActiveModel: (model) => {
				active = model;
			},
		});
		expect(
			await host.applyContextWindow({ provider: "plexus", id: "m1" }, 200),
		).toBe(200);
		expect(applied).toHaveLength(1);
		expect(applied[0]?.contextWindow).toBe(200);
		expect(active?.contextWindow).toBe(200);
		expect(
			await host.applyContextWindow(
				{ provider: "plexus", id: "m1" },
				undefined,
			),
		).toBe(1_000);
		expect(applied).toHaveLength(2);

		canonical = policyModel("m1", 1_000);
		active = policyModel("m1", 1_000);
		expect(
			await host.applyContextWindow({ provider: "plexus", id: "m1" }, 1_000),
		).toBe(1_000);
		expect(applied).toHaveLength(2);
	});

	test("returns undefined when no registry or catalog model exists", async () => {
		const host = createPolicyHost({
			getActiveModel: () => policyModel("m1", 1_000),
			getModels: () => [policyEntry("m1")],
			getRegistry: () => undefined,
			setModel: async () => true,
			setActiveModel: () => {},
		});
		expect(
			await host.applyContextWindow({ provider: "plexus", id: "m1" }, 200),
		).toBeUndefined();
	});
});

describe("session identity headers", () => {
	const ROOT_ID = "01a2495c-8f42-75a7-9bc8-75d3a941f287";
	const AGENT_ID = "01a249ad-e3a4-7000-8000-00000000000e";
	let agentDir: string;
	let savedApiKey: string | undefined;

	beforeEach(() => {
		agentDir = mkdtempSync(join(tmpdir(), "plexus-pi-identity-"));
		process.env.PI_CODING_AGENT_DIR = agentDir;
		// The ambient PLEXUS_API_KEY makes the extension register an extra
		// session_start handler that throws without a full registry mock.
		savedApiKey = process.env.PLEXUS_API_KEY;
		delete process.env.PLEXUS_API_KEY;
		resetConfigCache();
	});

	afterEach(() => {
		if (savedApiKey !== undefined) process.env.PLEXUS_API_KEY = savedApiKey;
		delete process.env.PI_CODING_AGENT_DIR;
		resetConfigCache();
		rmSync(agentDir, { recursive: true, force: true });
	});

	async function loadExtension() {
		const handlers = new Map<
			string,
			Array<(event: unknown, ctx: unknown) => unknown>
		>();
		const pi = {
			events: { on: () => () => {}, emit: () => {} },
			on: (
				event: string,
				handler: (event: unknown, ctx: unknown) => unknown,
			) => {
				handlers.set(event, [...(handlers.get(event) ?? []), handler]);
			},
			registerProvider: () => {},
			registerCommand: () => {},
			setModel: async () => true,
		} as unknown as ExtensionAPI;
		await plexusExtension(pi);
		return handlers;
	}

	function sessionCtx(sessionId: string, parentSession: string | undefined) {
		return {
			model: { provider: "plexus", id: "m", contextWindow: 1_000 },
			modelRegistry: { getProvider: () => undefined, find: () => undefined },
			sessionManager: {
				getSessionId: () => sessionId,
				getHeader: () => ({
					type: "session",
					id: sessionId,
					timestamp: "",
					cwd: "/",
					parentSession,
				}),
			},
		};
	}

	/**
	 * Fires every handler registered for an event. The extension may register
	 * more than one session_start handler (e.g. the env-api-key override), and
	 * the identity handler is not necessarily first.
	 */
	async function fireAll(
		handlers: Map<string, Array<(event: unknown, ctx: unknown) => unknown>>,
		event: string,
		ctx: unknown,
	) {
		for (const handler of handlers.get(event) ?? []) {
			await handler({}, ctx);
		}
	}

	test("session_start resolves a sub-agent identity from parentSession", async () => {
		const handlers = await loadExtension();
		await fireAll(handlers, "session_start", sessionCtx(AGENT_ID, ROOT_ID));
		const headers: Record<string, string | null> = {};
		const headerHandler = handlers.get("before_provider_headers")?.[0];
		expect(headerHandler).toBeDefined();
		await headerHandler?.(
			{ type: "before_provider_headers", headers },
			{ model: { provider: "plexus", id: "m" } },
		);
		expect(headers).toEqual({
			"x-plexus-session-id": ROOT_ID,
			"x-plexus-agent-id": AGENT_ID,
		});
	});

	test("a root session stamps session_id only", async () => {
		const handlers = await loadExtension();
		await fireAll(handlers, "session_start", sessionCtx(ROOT_ID, undefined));

		const headers: Record<string, string | null> = {};
		await handlers.get("before_provider_headers")?.[0]?.(
			{ type: "before_provider_headers", headers },
			{ model: { provider: "plexus", id: "m" } },
		);
		expect(headers).toEqual({ "x-plexus-session-id": ROOT_ID });
	});

	test("non-plexus models never see identity headers", async () => {
		const handlers = await loadExtension();
		await fireAll(handlers, "session_start", sessionCtx(AGENT_ID, ROOT_ID));

		const headers: Record<string, string | null> = {};
		await handlers.get("before_provider_headers")?.[0]?.(
			{ type: "before_provider_headers", headers },
			{
				model: { provider: "openai", id: "gpt-5", contextWindow: 1_000 },
				sessionManager: { getSessionId: () => AGENT_ID, getHeader: () => null },
			},
		);
		expect(headers).toEqual({});
	});

	test("no session_start means no identity and no headers", async () => {
		const handlers = await loadExtension();
		const headers: Record<string, string | null> = {};
		await handlers.get("before_provider_headers")?.[0]?.(
			{ type: "before_provider_headers", headers },
			sessionCtx(AGENT_ID, ROOT_ID),
		);
		expect(headers).toEqual({});
	});
});

describe("cross-session policy isolation", () => {
	let agentDir: string;

	beforeEach(() => {
		agentDir = mkdtempSync(join(tmpdir(), "plexus-pi-session-"));
		process.env.PI_CODING_AGENT_DIR = agentDir;
		resetConfigCache();
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(
			join(agentDir, "models-store.json"),
			JSON.stringify({
				plexus: {
					checkedAt: 1,
					models: [
						{
							...policyEntry("gpt-6.1-sol"),
							contextWindow: 1_000,
						},
						{
							id: "claude-haiku-5.5",
							name: "claude-haiku-5.5",
							provider: "plexus",
						},
					],
				},
			}),
			"utf8",
		);
		resetConfigCache();
	});

	afterEach(() => {
		delete process.env.PI_CODING_AGENT_DIR;
		resetConfigCache();
		rmSync(agentDir, { recursive: true, force: true });
	});

	async function createSession() {
		const handlers = new Map<
			string,
			Array<(event: unknown, ctx: unknown) => unknown>
		>();
		const channels = new Map<string, Array<(data: unknown) => void>>();
		const setModelCalls: Array<{ id: string; contextWindow: number }> = [];
		const registry = {
			getProvider: () => ({ auth: { apiKey: {} } }),
			find: (provider: string, id: string) => ({
				provider,
				id,
				contextWindow: SESSION_CANONICAL[id],
			}),
			refresh: async () => ({ aborted: false, errors: new Map() }),
		};
		const pi = {
			events: {
				on: (channel: string, handler: (data: unknown) => void) => {
					channels.set(channel, [...(channels.get(channel) ?? []), handler]);
					return () => {};
				},
				emit: (channel: string, data: unknown) => {
					for (const handler of channels.get(channel) ?? []) handler(data);
				},
			},
			on: (
				event: string,
				handler: (event: unknown, ctx: unknown) => unknown,
			) => {
				handlers.set(event, [...(handlers.get(event) ?? []), handler]);
			},
			registerProvider: () => {},
			registerCommand: () => {},
			setModel: async (model: { id: string; contextWindow: number }) => {
				setModelCalls.push({
					id: model.id,
					contextWindow: model.contextWindow,
				});
				return true;
			},
		} as unknown as ExtensionAPI;
		await plexusExtension(pi);
		const fire = async (event: string, payload: unknown, ctx: unknown) => {
			for (const handler of handlers.get(event) ?? [])
				await handler(payload, ctx);
			await new Promise((resolve) => setTimeout(resolve, 10));
		};
		return { fire, setModelCalls, registry };
	}

	const SESSION_CANONICAL: Record<string, number> = {
		"gpt-6.1-sol": 1_000,
		"claude-haiku-5.5": 500,
	};

	test("a parent's model change never swaps a child session's model", async () => {
		const parent = await createSession();
		const child = await createSession();

		// Child starts on its configured model; parent is already on gpt-6.1-sol.
		await parent.fire(
			"session_start",
			{},
			{
				model: { provider: "plexus", id: "gpt-6.1-sol", contextWindow: 1_000 },
				modelRegistry: parent.registry,
			},
		);
		await child.fire(
			"session_start",
			{},
			{
				model: {
					provider: "plexus",
					id: "claude-haiku-5.5",
					contextWindow: 500,
				},
				modelRegistry: child.registry,
			},
		);

		// Parent selects sol with a short budget, which previously reconciled the child.
		await parent.fire(
			"model_select",
			{ model: { provider: "plexus", id: "gpt-6.1-sol", contextWindow: 400 } },
			{
				model: { provider: "plexus", id: "gpt-6.1-sol", contextWindow: 400 },
				modelRegistry: parent.registry,
			},
		);

		expect(
			child.setModelCalls.filter((call) => call.id === "gpt-6.1-sol"),
		).toEqual([]);
		expect(child.setModelCalls).toEqual([]);
	});

	test("before_provider_request rewrites Gemini 4 thinkingBudget: -1 to thinkingLevel", async () => {
		const handlers = new Map<
			string,
			Array<(event: unknown, ctx: unknown) => unknown>
		>();
		const pi = {
			events: {
				on: () => () => {},
				emit: () => {},
			},
			on: (
				event: string,
				handler: (event: unknown, ctx: unknown) => unknown,
			) => {
				handlers.set(event, [...(handlers.get(event) ?? []), handler]);
			},
			registerProvider: () => {},
			registerCommand: () => {},
			setModel: async () => true,
			getThinkingLevel: () => "high",
		} as unknown as ExtensionAPI;
		await plexusExtension(pi);

		const handler = handlers.get("before_provider_request")?.[0];
		expect(handler).toBeDefined();

		const result = await handler?.(
			{
				type: "before_provider_request",
				payload: {
					model: "gemini-4-argon",
					config: {
						maxOutputTokens: 980_005,
						thinkingConfig: {
							includeThoughts: true,
							thinkingBudget: -1,
						},
					},
				},
			},
			{
				model: {
					provider: "plexus",
					id: "gemini-4-argon",
					api: "google-generative-ai",
					reasoning: true,
					thinkingLevelMap: {
						off: null,
						minimal: null,
						low: "low",
						medium: "medium",
						high: "high",
						xhigh: null,
						max: null,
					},
				},
				thinkingLevel: "high",
			},
		);

		expect(result).toEqual({
			model: "gemini-4-argon",
			config: {
				maxOutputTokens: 980_005,
				thinkingConfig: {
					includeThoughts: true,
					thinkingLevel: "HIGH",
				},
			},
		});
	});
});
