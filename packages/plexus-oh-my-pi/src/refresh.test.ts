import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Model } from "@oh-my-pi/pi-ai";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
} from "@oh-my-pi/pi-coding-agent";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils";
import { getBaseUrl, resetConfigCache } from "./config.ts";
import plexusExtension, { getProviderApiKeyConfig } from "./extension.ts";
import {
	readPlexusModelsBlock,
	writePlexusModelsBlock,
} from "./models-file.ts";

test("refresh replaces the live catalog and rebinds the selected model", async () => {
	const dir = mkdtempSync(join(tmpdir(), "plexus-refresh-"));
	const previousDir = getAgentDir();
	const oldUrl = Bun.env.PLEXUS_API_URL;
	const oldKey = Bun.env.PLEXUS_API_KEY;
	let data = [
		{ id: "selected", context_length: 100_000 },
		{ id: "removed", context_length: 100_000 },
	];
	let fail = false;
	const server = Bun.serve({
		port: 0,
		fetch: () =>
			fail
				? new Response("unavailable", { status: 503 })
				: Response.json({ data }),
	});
	Bun.env.PLEXUS_API_URL = `http://127.0.0.1:${server.port}`;
	Bun.env.PLEXUS_API_KEY = "fixture-key";
	setAgentDir(dir);
	resetConfigCache();
	const auth = await AuthStorage.create(":memory:");
	const registry = new ModelRegistry(auth, join(dir, "models.yml"));
	let command: Parameters<ExtensionAPI["registerCommand"]>[1] | undefined;
	let selected: Model | undefined;
	const notices: string[] = [];
	try {
		await plexusExtension({
			on() {},
			registerProvider(
				name: string,
				config: Parameters<ExtensionAPI["registerProvider"]>[1],
			) {
				registry.registerProvider(name, config, "ext://plexus-refresh-test");
			},
			unregisterProvider(name: string) {
				registry.unregisterProvider(name);
			},
			registerCommand(
				_name: string,
				config: Parameters<ExtensionAPI["registerCommand"]>[1],
			) {
				command = config;
			},
			async setModel(model: Model) {
				selected = model;
				return true;
			},
		} as unknown as ExtensionAPI);
		if (!command) throw new Error("command not registered");
		const context = {
			modelRegistry: registry,
			get model() {
				return selected;
			},
			ui: {
				notify(message: string) {
					notices.push(message);
				},
			},
		} as unknown as ExtensionCommandContext;
		await command.handler("refresh", context);
		selected = registry.find("plexus", "selected");
		expect(selected?.contextWindow).toBe(100_000);
		data = [
			{ id: "selected", context_length: 500_000 },
			{ id: "added", context_length: 200_000 },
		];
		await command.handler("refresh", context);
		expect(registry.find("plexus", "removed")).toBeUndefined();
		expect(registry.find("plexus", "added")?.contextWindow).toBe(200_000);
		expect(registry.find("plexus", "selected")?.contextWindow).toBe(500_000);
		expect(selected?.contextWindow).toBe(500_000);
		// The refreshed catalog is materialized in models.yml: a registry
		// constructed on the same dir with no extension sees the same rows.
		const block = readPlexusModelsBlock();
		expect(block?.models.map((m) => m.id)).toEqual(["selected", "added"]);
		const fresh = new ModelRegistry(auth, join(dir, "models.yml"));
		expect(fresh.find("plexus", "selected")?.contextWindow).toBe(500_000);
		expect(fresh.find("plexus", "added")?.contextWindow).toBe(200_000);
		expect(fresh.find("plexus", "removed")).toBeUndefined();
		fail = true;
		await command.handler("refresh", context);
		expect(notices.at(-1)).toContain("Refresh failed");
		expect(registry.find("plexus", "selected")?.contextWindow).toBe(500_000);
		expect(readPlexusModelsBlock()?.models.map((m) => m.id)).toEqual([
			"selected",
			"added",
		]);
		fail = false;
		data = [];
		await command.handler("refresh", context);
		expect(registry.find("plexus", "selected")).toBeUndefined();
		expect(registry.find("plexus", "added")).toBeUndefined();
		expect(readPlexusModelsBlock()?.models).toEqual([]);
		const freshEmpty = new ModelRegistry(auth, join(dir, "models.yml"));
		expect(freshEmpty.find("plexus", "selected")).toBeUndefined();
	} finally {
		await server.stop(true);
		registry.clearSourceRegistrations("ext://plexus-refresh-test");
		auth.close();
		setAgentDir(previousDir);
		resetConfigCache();
		if (oldUrl === undefined) delete Bun.env.PLEXUS_API_URL;
		else Bun.env.PLEXUS_API_URL = oldUrl;
		if (oldKey === undefined) delete Bun.env.PLEXUS_API_KEY;
		else Bun.env.PLEXUS_API_KEY = oldKey;
		rmSync(dir, { recursive: true, force: true });
	}
});

async function wireExtension(registry: ModelRegistry, sourceId: string) {
	let command: Parameters<ExtensionAPI["registerCommand"]>[1] | undefined;
	await plexusExtension({
		on() {},
		registerProvider(
			name: string,
			config: Parameters<ExtensionAPI["registerProvider"]>[1],
		) {
			registry.registerProvider(name, config, sourceId);
		},
		unregisterProvider(name: string) {
			registry.unregisterProvider(name);
		},
		registerCommand(
			_name: string,
			config: Parameters<ExtensionAPI["registerCommand"]>[1],
		) {
			command = config;
		},
		async setModel() {
			return true;
		},
	} as unknown as ExtensionAPI);
	if (!command) throw new Error("command not registered");
	const notices: string[] = [];
	const context = {
		modelRegistry: registry,
		model: undefined,
		ui: {
			notify(message: string) {
				notices.push(message);
			},
		},
	} as unknown as ExtensionCommandContext;
	return { command, context, notices };
}

test("a block OMP rejects is rolled back so other custom providers keep loading", async () => {
	const dir = mkdtempSync(join(tmpdir(), "plexus-rollback-"));
	const previousDir = getAgentDir();
	const oldUrl = Bun.env.PLEXUS_API_URL;
	const oldKey = Bun.env.PLEXUS_API_KEY;
	let data: unknown[] = [{ id: "good", context_length: 100_000 }];
	const server = Bun.serve({
		port: 0,
		fetch: () => Response.json({ data }),
	});
	Bun.env.PLEXUS_API_URL = `http://127.0.0.1:${server.port}`;
	Bun.env.PLEXUS_API_KEY = "fixture-key";
	setAgentDir(dir);
	resetConfigCache();
	const modelsPath = join(dir, "models.yml");
	writeFileSync(
		modelsPath,
		[
			"providers:",
			"  mine:",
			"    baseUrl: http://127.0.0.1:1/v1",
			"    apiKey: MINE_KEY",
			"    api: openai-completions",
			"    models:",
			"      - id: mine-model",
			"",
		].join("\n"),
	);
	const auth = await AuthStorage.create(":memory:");
	const registry = new ModelRegistry(auth, modelsPath);
	const sourceId = "ext://plexus-rollback-test";
	try {
		const { command, context, notices } = await wireExtension(
			registry,
			sourceId,
		);
		await command.handler("refresh", context);
		const accepted = readFileSync(modelsPath, "utf8");
		expect(accepted).toContain("id: good");

		// A server-authored compat value the models.yml schema rejects.
		data = [
			{
				id: "bad",
				context_length: 100_000,
				pi_options: { thinkingFormat: "not-a-format" },
			},
		];
		await command.handler("refresh", context);
		expect(notices.some((notice) => notice.includes("rejected"))).toBe(true);
		expect(readFileSync(modelsPath, "utf8")).toBe(accepted);
		expect(registry.getError()).toBeUndefined();
		expect(registry.find("mine", "mine-model")).toBeDefined();
		// The live registration still serves the new catalog.
		expect(registry.find("plexus", "bad")).toBeDefined();
	} finally {
		await server.stop(true);
		registry.clearSourceRegistrations(sourceId);
		auth.close();
		setAgentDir(previousDir);
		resetConfigCache();
		if (oldUrl === undefined) delete Bun.env.PLEXUS_API_URL;
		else Bun.env.PLEXUS_API_URL = oldUrl;
		if (oldKey === undefined) delete Bun.env.PLEXUS_API_KEY;
		else Bun.env.PLEXUS_API_KEY = oldKey;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("startup registers models.yml rows before any network", async () => {
	const dir = mkdtempSync(join(tmpdir(), "plexus-startup-"));
	const previousDir = getAgentDir();
	const oldUrl = Bun.env.PLEXUS_API_URL;
	const oldKey = Bun.env.PLEXUS_API_KEY;
	let requests = 0;
	const server = Bun.serve({
		port: 0,
		fetch: () => {
			requests++;
			return Response.json({ data: [{ id: "remote" }] });
		},
	});
	Bun.env.PLEXUS_API_URL = `http://127.0.0.1:${server.port}`;
	Bun.env.PLEXUS_API_KEY = "fixture-key";
	setAgentDir(dir);
	resetConfigCache();
	const auth = await AuthStorage.create(":memory:");
	const registry = new ModelRegistry(auth, join(dir, "models.yml"));
	const sourceId = "ext://plexus-startup-test";
	try {
		const baseUrl = getBaseUrl();
		if (!baseUrl) throw new Error("base URL not resolved");
		await writePlexusModelsBlock({
			baseUrl,
			auth: getProviderApiKeyConfig(),
			models: [
				{
					id: "from-file",
					name: "From File",
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 123_000,
					maxTokens: 8_192,
				},
			],
		});
		await wireExtension(registry, sourceId);
		expect(requests).toBe(0);
		expect(registry.find("plexus", "from-file")?.contextWindow).toBe(123_000);
		expect(registry.find("plexus", "remote")).toBeUndefined();
	} finally {
		await server.stop(true);
		registry.clearSourceRegistrations(sourceId);
		auth.close();
		setAgentDir(previousDir);
		resetConfigCache();
		if (oldUrl === undefined) delete Bun.env.PLEXUS_API_URL;
		else Bun.env.PLEXUS_API_URL = oldUrl;
		if (oldKey === undefined) delete Bun.env.PLEXUS_API_KEY;
		else Bun.env.PLEXUS_API_KEY = oldKey;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("first run without models.yml fetches the catalog before startup finishes", async () => {
	const dir = mkdtempSync(join(tmpdir(), "plexus-bootstrap-"));
	const previousDir = getAgentDir();
	const oldUrl = Bun.env.PLEXUS_API_URL;
	const oldKey = Bun.env.PLEXUS_API_KEY;
	const server = Bun.serve({
		port: 0,
		fetch: () => Response.json({ data: [{ id: "default-model" }] }),
	});
	Bun.env.PLEXUS_API_URL = `http://127.0.0.1:${server.port}`;
	Bun.env.PLEXUS_API_KEY = "fixture-key";
	setAgentDir(dir);
	resetConfigCache();
	const auth = await AuthStorage.create(":memory:");
	const registry = new ModelRegistry(auth, join(dir, "models.yml"));
	const sourceId = "ext://plexus-bootstrap-test";
	try {
		// OMP resolves the configured default model right after the factory
		// settles, before any session_start refresh.
		await wireExtension(registry, sourceId);
		expect(registry.find("plexus", "default-model")).toBeDefined();
		expect(readPlexusModelsBlock()?.models.map((model) => model.id)).toEqual([
			"default-model",
		]);
	} finally {
		await server.stop(true);
		registry.clearSourceRegistrations(sourceId);
		auth.close();
		setAgentDir(previousDir);
		resetConfigCache();
		if (oldUrl === undefined) delete Bun.env.PLEXUS_API_URL;
		else Bun.env.PLEXUS_API_URL = oldUrl;
		if (oldKey === undefined) delete Bun.env.PLEXUS_API_KEY;
		else Bun.env.PLEXUS_API_KEY = oldKey;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("anthropic and judge rows keep their own baseUrls with the extension loaded", async () => {
	const dir = mkdtempSync(join(tmpdir(), "plexus-baseurls-"));
	const previousDir = getAgentDir();
	const oldUrl = Bun.env.PLEXUS_API_URL;
	const oldKey = Bun.env.PLEXUS_API_KEY;
	const server = Bun.serve({
		port: 0,
		fetch: () =>
			Response.json({
				data: [
					{ id: "chat", context_length: 100_000 },
					{
						id: "claude-x",
						preferred_api: "anthropic-messages",
						context_length: 100_000,
					},
					{ id: "judge-x", type: "decisions", context_length: 100_000 },
				],
			}),
	});
	Bun.env.PLEXUS_API_URL = `http://127.0.0.1:${server.port}`;
	Bun.env.PLEXUS_API_KEY = "fixture-key";
	setAgentDir(dir);
	resetConfigCache();
	const auth = await AuthStorage.create(":memory:");
	const registry = new ModelRegistry(auth, join(dir, "models.yml"));
	const sourceId = "ext://plexus-baseurls-test";
	try {
		const { command, context } = await wireExtension(registry, sourceId);
		await command.handler("refresh", context);
		const root = `http://127.0.0.1:${server.port}`;
		expect(registry.find("plexus", "chat")?.baseUrl).toBe(`${root}/v1`);
		const anthropic = registry.find("plexus", "claude-x");
		expect(anthropic?.api).toBe("anthropic-messages");
		expect(anthropic?.baseUrl).toBe(root);
		const judge = registry.find("plexus", "judge-x");
		expect(judge?.api).toBe("typesafe");
		expect(judge?.kind).toBe("judge");
		expect(judge?.baseUrl).toBe(root);
	} finally {
		await server.stop(true);
		registry.clearSourceRegistrations(sourceId);
		auth.close();
		setAgentDir(previousDir);
		resetConfigCache();
		if (oldUrl === undefined) delete Bun.env.PLEXUS_API_URL;
		else Bun.env.PLEXUS_API_URL = oldUrl;
		if (oldKey === undefined) delete Bun.env.PLEXUS_API_KEY;
		else Bun.env.PLEXUS_API_KEY = oldKey;
		rmSync(dir, { recursive: true, force: true });
	}
});
