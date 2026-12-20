import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
} from "@oh-my-pi/pi-coding-agent";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils";
import { getUseShortNames, resetConfigCache } from "./config.ts";
import plexusExtension from "./extension.ts";
import { readPlexusModelsBlock } from "./models-file.ts";

test("/plexus short-names persists, reloads, and spares judge models", async () => {
	const dir = mkdtempSync(join(tmpdir(), "plexus-short-names-"));
	const previousDir = getAgentDir();
	const oldUrl = Bun.env.PLEXUS_API_URL;
	const oldKey = Bun.env.PLEXUS_API_KEY;
	const server = Bun.serve({
		port: 0,
		fetch: () =>
			Response.json({
				data: [
					{
						id: "chat",
						name: "Chat Model Long Name",
						short_name: "Chat",
						context_length: 100_000,
					},
					{
						id: "judge",
						type: "decisions",
						name: "Judge Model Long Name",
						short_name: "Judge",
						context_length: 100_000,
					},
				],
			}),
	});
	Bun.env.PLEXUS_API_URL = `http://127.0.0.1:${server.port}`;
	Bun.env.PLEXUS_API_KEY = "fixture-key";
	setAgentDir(dir);
	resetConfigCache();
	const auth = await AuthStorage.create(":memory:");
	const registry = new ModelRegistry(auth, join(dir, "models.yml"));
	let command: Parameters<ExtensionAPI["registerCommand"]>[1] | undefined;
	const notices: string[] = [];
	try {
		await plexusExtension({
			on() {},
			registerProvider(
				name: string,
				config: Parameters<ExtensionAPI["registerProvider"]>[1],
			) {
				registry.registerProvider(name, config, "ext://plexus-short-names");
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
		const context = {
			modelRegistry: registry,
			model: undefined,
			ui: {
				notify(message: string) {
					notices.push(message);
				},
			},
		} as unknown as ExtensionCommandContext;
		await command.handler("refresh", context);
		expect(registry.find("plexus", "chat")?.name).toBe("Chat Model Long Name");

		await command.handler("short-names on", context);
		expect(getUseShortNames()).toBe(true);
		expect(
			JSON.parse(
				readFileSync(join(dir, "extensions/plexus/config.json"), "utf8"),
			).useShortNames,
		).toBe(true);
		expect(registry.find("plexus", "chat")?.name).toBe("Chat");
		expect(
			readPlexusModelsBlock()?.models.find((m) => m.id === "chat")?.name,
		).toBe("Chat");
		expect(registry.find("plexus", "judge")?.name).toBe(
			"Judge Model Long Name",
		);

		await command.handler("short-names off", context);
		expect(getUseShortNames()).toBe(false);
		expect(registry.find("plexus", "chat")?.name).toBe("Chat Model Long Name");

		// No argument toggles.
		await command.handler("short-names", context);
		expect(getUseShortNames()).toBe(true);
		expect(registry.find("plexus", "chat")?.name).toBe("Chat");
		await command.handler("short-names", context);
		expect(getUseShortNames()).toBe(false);
	} finally {
		await server.stop(true);
		registry.clearSourceRegistrations("ext://plexus-short-names");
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
