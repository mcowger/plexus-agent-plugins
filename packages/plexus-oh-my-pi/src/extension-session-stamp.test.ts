import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { setAgentDir } from "@oh-my-pi/pi-utils";
import { resetConfigCache } from "./config.ts";
import plexusExtension from "./extension.ts";

const ROOT_ID = "01a2495c-8f42-75a7-9bc8-75d3a941f287";
const AGENT_ID = "01a249ad-e3a4-7000-8000-00000000000e";

type Handler = (event: unknown, ctx: unknown) => unknown;

/** Runs plexusExtension against a fake pi and returns its request handler. */
async function loadBeforeProviderRequest(): Promise<Handler> {
	const handlers = new Map<string, Handler>();
	await plexusExtension({
		on(event: string, handler: Handler) {
			handlers.set(event, handler);
		},
		registerCommand() {},
		registerProvider() {},
	} as unknown as ExtensionAPI);
	const before = handlers.get("before_provider_request");
	if (!before)
		throw new Error("before_provider_request handler not registered");
	return before;
}

function sessionContext(
	sessionId: string,
	file: string | undefined,
	api: string,
) {
	return {
		sessionManager: {
			getSessionId: () => sessionId,
			getSessionFile: () => file,
		},
		model: { api },
	};
}

/** Creates the root session file plus its artifact dir; returns both paths. */
function makeRoot(dir: string): { rootFile: string; agentDir: string } {
	const rootFile = join(dir, `2026-12-06T04-47-39-504Z_${ROOT_ID}.jsonl`);
	writeFileSync(rootFile, "");
	const agentDir = rootFile.slice(0, -".jsonl".length);
	mkdirSync(agentDir, { recursive: true });
	return { rootFile, agentDir };
}

test("stamps the sub-agent identity into openai-completions payloads", async () => {
	const dir = mkdtempSync(join(tmpdir(), "plexus-stamp-"));
	setAgentDir(dir);
	resetConfigCache();
	try {
		const { agentDir } = makeRoot(dir);
		const agentFile = join(agentDir, `${AGENT_ID}.jsonl`);
		writeFileSync(agentFile, "");

		const stamped = (await loadBeforeProviderRequest())(
			{
				type: "before_provider_request",
				payload: { model: "m", messages: [] },
			},
			sessionContext(AGENT_ID, agentFile, "openai-completions"),
		) as Record<string, unknown>;
		expect(stamped.x_plexus).toEqual({
			session_id: ROOT_ID,
			agent_id: AGENT_ID,
		});
		expect("x_plexus" in { model: "m", messages: [] }).toBe(false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
		resetConfigCache();
	}
});

test("leaves payloads unstamped for apis without a payload hook", async () => {
	const dir = mkdtempSync(join(tmpdir(), "plexus-stamp-"));
	setAgentDir(dir);
	resetConfigCache();
	try {
		const { rootFile } = makeRoot(dir);
		const result = (await loadBeforeProviderRequest())(
			{
				type: "before_provider_request",
				payload: { model: "m", messages: [] },
			},
			sessionContext(ROOT_ID, rootFile, "google"),
		);
		expect(result).toBeUndefined();
	} finally {
		rmSync(dir, { recursive: true, force: true });
		resetConfigCache();
	}
});

test("stamps root sessions with session_id only", async () => {
	const dir = mkdtempSync(join(tmpdir(), "plexus-stamp-"));
	setAgentDir(dir);
	resetConfigCache();
	try {
		const { rootFile } = makeRoot(dir);
		const stamped = (await loadBeforeProviderRequest())(
			{ type: "before_provider_request", payload: {} },
			sessionContext(ROOT_ID, rootFile, "openai-responses"),
		) as Record<string, unknown>;
		expect(stamped.x_plexus).toEqual({ session_id: ROOT_ID });
	} finally {
		rmSync(dir, { recursive: true, force: true });
		resetConfigCache();
	}
});
