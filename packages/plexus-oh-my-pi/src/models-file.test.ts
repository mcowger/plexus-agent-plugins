import { afterEach, describe, expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderModelConfig } from "@oh-my-pi/pi-coding-agent";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils";
import { getBundledModels, getBundledProviders } from "@oh-my-pi/pi-catalog";
import {
	convertDescriptors,
	type PlexusApiModel,
} from "../../plexus-models/src/index.ts";
import { getOmpCompatKeySets } from "../scripts/omp-compat-key-sets.ts";
import { descriptorToOhMyPiModel } from "./mapper.ts";
import {
	OMP_COMPAT_KEYS,
	OMP_WHEN_THINKING_COMPAT_KEYS,
} from "./omp-compat-keys.ts";
import {
	getModelsFilePath,
	type PlexusModelsBlock,
	PlexusModelsFileConflictError,
	readPlexusModelsBlock,
	writePlexusModelsBlock,
} from "./models-file.ts";

const PLEXUS_DIALECTS: Record<string, true> = {
	"openai-completions": true,
	"openai-responses": true,
	"anthropic-messages": true,
	"google-generative-ai": true,
};

const BASE_URL = "https://plexus.example.com/v1";

const MODELS: ProviderModelConfig[] = [
	{
		id: "chat-model",
		name: "Chat Model",
		api: "openai-completions",
		provider: "plexus",
		baseUrl: BASE_URL,
		reasoning: true,
		thinking: {
			mode: "effort",
			efforts: ["low", "medium", "high"],
			effortMap: { low: "low", medium: "medium", high: "high" },
		},
		input: ["text"],
		cost: { input: 1.25, output: 5, cacheRead: 0.125, cacheWrite: 1.25 },
		contextWindow: 128_000,
		maxTokens: 16_384,
		compat: {
			supportsReasoningEffort: true,
			reasoningDisableMode: "none-effort",
		},
	} as ProviderModelConfig,
	{
		id: "anthropic-model",
		name: "Anthropic Model",
		api: "anthropic-messages",
		provider: "plexus",
		baseUrl: "https://plexus.example.com",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
		contextWindow: 200_000,
		maxTokens: 8192,
	} as ProviderModelConfig,
	{
		id: "judge-model",
		name: "Judge Model",
		api: "typesafe",
		kind: "judge",
		provider: "plexus",
		baseUrl: "https://plexus.example.com",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 4096,
	} as ProviderModelConfig,
];

let dir = "";
let previousAgentDir = "";
let previousApiKey: string | undefined;

function setup(): string {
	dir = mkdtempSync(join(tmpdir(), "plexus-models-file-"));
	previousAgentDir = getAgentDir();
	previousApiKey = Bun.env.PLEXUS_API_KEY;
	setAgentDir(dir);
	return dir;
}

afterEach(() => {
	setAgentDir(previousAgentDir);
	if (previousApiKey === undefined) delete Bun.env.PLEXUS_API_KEY;
	else Bun.env.PLEXUS_API_KEY = previousApiKey;
	if (dir) rmSync(dir, { recursive: true, force: true });
	dir = "";
});

function expectNoDroppedEntries(registry: ModelRegistry): void {
	expect(registry.getError()).toBeUndefined();
	expect(
		registry
			.drainConfigWarnings()
			.filter((warning) => warning.includes("plexus")),
	).toEqual([]);
}

describe("models-file round-trip", () => {
	test("env apiKey auth round-trips and a real registry resolves rows and the env key", async () => {
		setup();
		Bun.env.PLEXUS_API_KEY = "env-resolved-key";
		const block: PlexusModelsBlock = {
			baseUrl: BASE_URL,
			auth: { apiKey: "PLEXUS_API_KEY", authHeader: true },
			models: MODELS,
		};
		await writePlexusModelsBlock(block);
		expect(existsSync(join(dir, "models.yml"))).toBe(true);
		expect(readPlexusModelsBlock()).toEqual(block);

		const auth = await AuthStorage.create(":memory:");
		try {
			const registry = new ModelRegistry(auth, join(dir, "models.yml"));
			const chat = registry.find("plexus", "chat-model");
			const anthropic = registry.find("plexus", "anthropic-model");
			const judge = registry.find("plexus", "judge-model");
			expect(chat?.api).toBe("openai-completions");
			expect(chat?.baseUrl).toBe(BASE_URL);
			expect(chat?.thinking).toMatchObject({
				mode: "effort",
				efforts: ["low", "medium", "high"],
			});
			expect(chat?.cost.input).toBe(1.25);
			expect(anthropic?.api).toBe("anthropic-messages");
			expect(anthropic?.baseUrl).toBe("https://plexus.example.com");
			expect(judge?.api).toBe("typesafe");
			expect(judge?.kind).toBe("judge");
			expect(judge?.baseUrl).toBe("https://plexus.example.com");
			expectNoDroppedEntries(registry);
			if (!chat) throw new Error("chat model not registered");
			await expect(registry.getApiKey(chat)).resolves.toBe("env-resolved-key");
		} finally {
			auth.close();
		}
	});

	test("login-only {} auth writes auth: oauth, round-trips to {}, and resolves the stored login key", async () => {
		setup();
		delete Bun.env.PLEXUS_API_KEY;
		const block: PlexusModelsBlock = {
			baseUrl: BASE_URL,
			auth: {},
			models: MODELS,
		};
		await writePlexusModelsBlock(block);
		expect(readFileSync(join(dir, "models.yml"), "utf8")).toContain(
			"auth: oauth",
		);
		expect(readPlexusModelsBlock()).toEqual(block);

		const auth = await AuthStorage.create(":memory:");
		try {
			await auth.credentials.set("plexus", {
				type: "api_key",
				key: "stored-login-key",
				source: "login",
			});
			const registry = new ModelRegistry(auth, join(dir, "models.yml"));
			const chat = registry.find("plexus", "chat-model");
			expect(chat?.baseUrl).toBe(BASE_URL);
			expectNoDroppedEntries(registry);
			if (!chat) throw new Error("chat model not registered");
			await expect(registry.getApiKey(chat)).resolves.toBe("stored-login-key");
			await expect(registry.getApiKeyForProvider("plexus")).resolves.toBe(
				"stored-login-key",
			);
		} finally {
			auth.close();
		}
	});

	test("empty models list writes a block the registry accepts with zero plexus models", async () => {
		setup();
		const block: PlexusModelsBlock = {
			baseUrl: BASE_URL,
			auth: { apiKey: "PLEXUS_API_KEY", authHeader: true },
			models: [],
		};
		await writePlexusModelsBlock(block);
		expect(readPlexusModelsBlock()).toEqual(block);

		const auth = await AuthStorage.create(":memory:");
		try {
			const registry = new ModelRegistry(auth, join(dir, "models.yml"));
			expect(registry.find("plexus", "chat-model")).toBeUndefined();
			expect(
				registry.getAll("all").filter((model) => model.provider === "plexus"),
			).toEqual([]);
			expectNoDroppedEntries(registry);
		} finally {
			auth.close();
		}
	});

	test("every bundled model mapped as a Plexus row loads under the models.yml schema without warnings", async () => {
		setup();
		const apiModels: PlexusApiModel[] = [];
		for (const provider of getBundledProviders()) {
			for (const model of getBundledModels(provider)) {
				if (PLEXUS_DIALECTS[model.api] !== true) continue;
				apiModels.push({
					id: `row-${apiModels.length}`,
					preferred_api: model.api,
					pi_provider: provider,
					pi_model: model.id,
					supported_parameters: ["reasoning"],
				});
			}
		}
		// Heuristic-only rows (no bundled match), e.g. pi's `deepseek` format.
		for (const provider of ["deepseek", "zai", "openrouter", "moonshot"]) {
			apiModels.push({
				id: `heuristic-${provider}`,
				preferred_api: "openai-completions",
				pi_provider: provider,
			});
		}
		const models = convertDescriptors(apiModels, BASE_URL, []).map(
			(descriptor) => descriptorToOhMyPiModel(descriptor),
		);
		await writePlexusModelsBlock({
			baseUrl: BASE_URL,
			auth: { apiKey: "PLEXUS_API_KEY", authHeader: true },
			models,
		});

		const auth = await AuthStorage.create(":memory:");
		try {
			const registry = new ModelRegistry(auth, join(dir, "models.yml"));
			expectNoDroppedEntries(registry);
			expect(
				registry.getAll("all").filter((model) => model.provider === "plexus"),
			).toHaveLength(models.length);
		} finally {
			auth.close();
		}
	});

	test("mapped pi_options survive the models.yml compat allowlist", async () => {
		setup();
		const [chat] = convertDescriptors(
			[
				{
					id: "chat",
					preferred_api: "chat_completions",
					pi_options: {
						requiresReasoningContentOnAssistantMessages: true,
						supportsMidConvoSystemMessages: true,
					},
				},
			],
			BASE_URL,
		).map((descriptor) => descriptorToOhMyPiModel(descriptor));
		const [anthropic] = convertDescriptors(
			[
				{
					id: "anthropic",
					preferred_api: "messages",
					pi_options: {
						supportsTemperature: false,
						supportsMidConvoSystemMessages: true,
						supportsMidConvoToolChanges: true,
						supportsMidConvoEffort: true,
						supportsStrictTools: true,
						supportsOpenAIGrammarTools: true,
					},
				},
			],
			BASE_URL,
		).map((descriptor) => descriptorToOhMyPiModel(descriptor));
		const [responses] = convertDescriptors(
			[
				{
					id: "responses",
					preferred_api: "responses",
					pi_options: { supportsMaxOutputTokens: false },
				},
			],
			BASE_URL,
		).map((descriptor) => descriptorToOhMyPiModel(descriptor));

		await writePlexusModelsBlock({
			baseUrl: BASE_URL,
			auth: { apiKey: "PLEXUS_API_KEY", authHeader: true },
			models: [chat!, anthropic!, responses!],
		});

		const block = readPlexusModelsBlock();
		const chatCompat = block?.models.find((model) => model.id === "chat")
			?.compat as Record<string, unknown> | undefined;
		expect(chatCompat).toMatchObject({
			requiresReasoningContentForAllAssistantTurns: true,
		});
		expect(chatCompat).not.toHaveProperty(
			"requiresReasoningContentOnAssistantMessages",
		);
		expect(chatCompat).not.toHaveProperty("supportsMidConvoSystemMessages");

		const anthropicCompat = block?.models.find(
			(model) => model.id === "anthropic",
		)?.compat as Record<string, unknown> | undefined;
		expect(anthropicCompat).toMatchObject({
			supportsSamplingParams: false,
			supportsMidConversationSystem: true,
			supportsMidConversationToolChanges: true,
			supportsPerMessageEffort: true,
			supportsStrictMode: true,
			disableStrictTools: false,
		});
		expect(anthropicCompat).not.toHaveProperty("supportsTemperature");
		expect(anthropicCompat).not.toHaveProperty("supportsStrictTools");
		expect(anthropicCompat).not.toHaveProperty("supportsOpenAIGrammarTools");

		const responsesModel = block?.models.find(
			(model) => model.id === "responses",
		);
		expect(responsesModel).toHaveProperty("omitMaxOutputTokens", true);
		expect(responsesModel?.compat).not.toHaveProperty(
			"supportsMaxOutputTokens",
		);

		const auth = await AuthStorage.create(":memory:");
		try {
			const registry = new ModelRegistry(auth, join(dir, "models.yml"));
			expectNoDroppedEntries(registry);
		} finally {
			auth.close();
		}
	});

	test("the generated compat allowlist matches the installed Oh My Pi schema", () => {
		const { compat, whenThinking } = getOmpCompatKeySets();
		expect(Object.keys(OMP_COMPAT_KEYS).sort()).toEqual(compat);
		expect(Object.keys(OMP_WHEN_THINKING_COMPAT_KEYS).sort()).toEqual(
			whenThinking,
		);
	});

	test("read returns undefined when the file is missing", async () => {
		setup();
		expect(readPlexusModelsBlock()).toBeUndefined();
	});
});

describe("models-file preservation and conflicts", () => {
	test("other providers, comments, and top-level keys are preserved outside the plexus block", async () => {
		setup();
		const existing = [
			"# my hand-written models",
			"providers:",
			"  # paintings provider",
			"  other:",
			"    baseUrl: https://other.example/v1",
			"    apiKey: OTHER_KEY  # keep this comment",
			"    models:",
			"      - id: other-model",
			"        name: Other Model",
			"        api: openai-completions",
			"        input: [text]",
			"        cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }",
			"        contextWindow: 32000",
			"        maxTokens: 4096",
			"# trailing comment",
			"",
		].join("\n");
		writeFileSync(join(dir, "models.yml"), existing);

		const block: PlexusModelsBlock = {
			baseUrl: BASE_URL,
			auth: {},
			models: MODELS,
		};
		await writePlexusModelsBlock(block);
		const written = readFileSync(join(dir, "models.yml"), "utf8");
		expect(written).toContain("# my hand-written models");
		expect(written).toContain(
			[
				"  # paintings provider",
				"  other:",
				"    baseUrl: https://other.example/v1",
				"    apiKey: OTHER_KEY  # keep this comment",
				"    models:",
				"      - id: other-model",
				"        name: Other Model",
				"        api: openai-completions",
				"        input: [text]",
				"        cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }",
				"        contextWindow: 32000",
				"        maxTokens: 4096",
			].join("\n"),
		);
		expect(written).toContain("# trailing comment");
		expect(readPlexusModelsBlock()).toEqual(block);

		// A second write replaces only the managed block.
		const updated: PlexusModelsBlock = { ...block, models: [MODELS[0]!] };
		await writePlexusModelsBlock(updated);
		expect(readPlexusModelsBlock()).toEqual(updated);
		const rewritten = readFileSync(join(dir, "models.yml"), "utf8");
		expect(rewritten).toContain("# paintings provider");
		expect(rewritten).not.toContain("judge-model");
	});

	test("unmanaged existing plexus block: read is undefined, write throws, file untouched", async () => {
		setup();
		const existing = [
			"providers:",
			"  plexus:",
			"    baseUrl: https://mine.example/v1",
			"    apiKey: MINE",
			"    models: []",
			"",
		].join("\n");
		const path = join(dir, "models.yml");
		writeFileSync(path, existing);

		expect(readPlexusModelsBlock()).toBeUndefined();
		await expect(
			writePlexusModelsBlock({
				baseUrl: BASE_URL,
				auth: {},
				models: MODELS,
			}),
		).rejects.toBeInstanceOf(PlexusModelsFileConflictError);
		expect(readFileSync(path, "utf8")).toBe(existing);
	});

	test("uses models.yaml when only that file exists", async () => {
		setup();
		writeFileSync(join(dir, "models.yaml"), "providers: {}\n");
		expect(getModelsFilePath()).toBe(join(dir, "models.yaml"));
		const block: PlexusModelsBlock = {
			baseUrl: BASE_URL,
			auth: {},
			models: [],
		};
		await writePlexusModelsBlock(block);
		expect(existsSync(join(dir, "models.yml"))).toBe(false);
		expect(readPlexusModelsBlock()).toEqual(block);
	});

	test("creates the agent directory when missing", async () => {
		previousAgentDir = getAgentDir();
		previousApiKey = Bun.env.PLEXUS_API_KEY;
		const root = mkdtempSync(join(tmpdir(), "plexus-models-file-root-"));
		dir = root;
		const nested = join(root, "agent");
		setAgentDir(nested);
		mkdirSync(join(root, "keep"), { recursive: true });
		expect(existsSync(nested)).toBe(false);
		const block: PlexusModelsBlock = {
			baseUrl: BASE_URL,
			auth: {},
			models: [],
		};
		await writePlexusModelsBlock(block);
		expect(readPlexusModelsBlock()).toEqual(block);
	});
});
