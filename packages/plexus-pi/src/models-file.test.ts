import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import {
	PlexusModelsFileConflictError,
	readPlexusModelsBlock,
	writePlexusModelsBlock,
} from "./models-file.ts";

let dir: string;
let path: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "plexus-pi-models-"));
	process.env.PI_CODING_AGENT_DIR = dir;
	path = join(dir, "models.json");
});
afterEach(() => {
	delete process.env.PI_CODING_AGENT_DIR;
	rmSync(dir, { recursive: true, force: true });
});

const model = {
	id: "glm-5",
	name: "GLM 5",
	api: "openai-completions",
	provider: "plexus",
	baseUrl: "https://plexus.test/v1",
	reasoning: true,
	input: ["text"],
	cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 16_000,
	plexusShortName: "g5",
	plexusContextPolicy: { x: 1 },
} as unknown as ProviderModelConfig;

const block = (models = [model]) => ({
	baseUrl: "https://plexus.test/v1",
	apiKeyEnv: "PLEXUS_API_KEY",
	models,
});

describe("writePlexusModelsBlock", () => {
	test("creates a marked block and drops non-schema fields", async () => {
		expect(await writePlexusModelsBlock(block())).toBe("written");
		const text = readFileSync(path, "utf8");
		expect(text).toContain("// managed-by: @mcowger/pi-plexus");
		expect(text).not.toContain("plexusShortName");
		expect(text).not.toContain('"provider"');
		expect(readPlexusModelsBlock()?.apiKey).toBe("${PLEXUS_API_KEY}");
	});

	test("preserves other providers and comments, and is idempotent", async () => {
		writeFileSync(
			path,
			`{\n  // mine\n  "providers": {\n    "ollama": { "baseUrl": "http://x/v1", "api": "openai-completions", "apiKey": "k", "models": [{ "id": "q" }] }\n  }\n}\n`,
			"utf8",
		);
		expect(await writePlexusModelsBlock(block())).toBe("written");
		expect(await writePlexusModelsBlock(block())).toBe("unchanged");
		const text = readFileSync(path, "utf8");
		expect(text).toContain("// mine");
		expect(text).toContain('"ollama"');

		const next = { ...model, id: "glm-6" } as ProviderModelConfig;
		expect(await writePlexusModelsBlock(block([next]))).toBe("written");
		const after = readFileSync(path, "utf8");
		expect(after).toContain("glm-6");
		expect(after).not.toContain('"glm-5"');
		expect(after.match(/managed-by/g)).toHaveLength(1);
	});

	test("refuses an unmarked plexus entry and unparseable files", async () => {
		const handWritten =
			'{ "providers": { "plexus": { "baseUrl": "http://x" } } }';
		writeFileSync(path, handWritten, "utf8");
		await expect(writePlexusModelsBlock(block())).rejects.toBeInstanceOf(
			PlexusModelsFileConflictError,
		);
		expect(readFileSync(path, "utf8")).toBe(handWritten);

		writeFileSync(path, "{ nope", "utf8");
		await expect(writePlexusModelsBlock(block())).rejects.toBeInstanceOf(
			PlexusModelsFileConflictError,
		);
		expect(readFileSync(path, "utf8")).toBe("{ nope");
	});
});
