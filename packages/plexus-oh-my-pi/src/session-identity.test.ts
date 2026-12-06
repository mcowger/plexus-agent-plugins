import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	resolvePlexusIdentity,
	resolvePlexusIdentityFromChain,
	setPlexusIdentityHeaders,
	stampPayload,
	stampableApi,
} from "./session-identity.ts";

const ROOT_ID = "01a2495c-8f42-75a7-9bc8-75d3a941f287";
const AGENT_ID = "01a249ad-e3a4-7000-8000-00000000000e";
const TMP = join(tmpdir(), `plexus-session-identity-${process.pid}`);

afterAll(() => {
	rmSync(TMP, { recursive: true, force: true });
});

/** Creates a root session file and returns its path. */
function makeRootSession(name: string): string {
	mkdirSync(TMP, { recursive: true });
	const file = join(TMP, `2026-12-06T04-47-39-504Z_${name}.jsonl`);
	writeFileSync(file, "");
	return file;
}

function session(file: string | undefined, sessionId: string) {
	return { getSessionFile: () => file, getSessionId: () => sessionId };
}

describe("resolvePlexusIdentity", () => {
	test("root session: the session id alone, no agent id", () => {
		const file = makeRootSession(ROOT_ID);
		expect(resolvePlexusIdentity(session(file, ROOT_ID))).toEqual({
			sessionId: ROOT_ID,
		});
	});

	test("sub-agent session: root from the artifact-dir walk, own id as agent", () => {
		const rootFile = makeRootSession(ROOT_ID);
		const agentDir = rootFile.slice(0, -".jsonl".length);
		mkdirSync(agentDir, { recursive: true });
		const agentFile = join(agentDir, AGENT_ID + ".jsonl");
		writeFileSync(agentFile, "");
		expect(resolvePlexusIdentity(session(agentFile, AGENT_ID))).toEqual({
			sessionId: ROOT_ID,
			agentId: AGENT_ID,
		});
	});

	test("a nested dir that is not an artifact dir stops the walk", () => {
		const rootFile = makeRootSession(ROOT_ID);
		const agentDir = rootFile.slice(0, -".jsonl".length);
		const nestedDir = join(agentDir, "nested");
		mkdirSync(nestedDir, { recursive: true });
		// omp's walk only crosses directories that ARE artifact dirs (a
		// `<dir>.jsonl` sibling exists). `nested.jsonl` does not, so the walk
		// stops here and the leaf's unparseable name yields no identity.
		const nestedFile = join(nestedDir, "grandchild.jsonl");
		writeFileSync(nestedFile, "");
		expect(
			resolvePlexusIdentity(session(nestedFile, AGENT_ID)),
		).toBeUndefined();
	});

	test("no session file: no identity, never a guess", () => {
		expect(resolvePlexusIdentity(session(undefined, AGENT_ID))).toBeUndefined();
	});

	test("session file whose id cannot be parsed: no identity", () => {
		mkdirSync(TMP, { recursive: true });
		const file = join(TMP, "plain-name.jsonl");
		writeFileSync(file, "");
		expect(resolvePlexusIdentity(session(file, AGENT_ID))).toBeUndefined();
	});

	test("walk stops at the cap instead of looping forever", () => {
		// Chain artifacts dirs 9 deep (`<dir>.jsonl` at every level). The walk
		// is capped at 8 hops, so a pathological chain terminates; the leaf's
		// name carries no timestamped id, so resolution ends without identity.
		let chainDir = join(TMP, "cap");
		mkdirSync(chainDir, { recursive: true });
		for (let i = 0; i < 9; i++) {
			writeFileSync(`${chainDir}.jsonl`, "");
			chainDir = join(chainDir, "child");
			mkdirSync(chainDir, { recursive: true });
		}
		const leaf = join(chainDir, "leaf.jsonl");
		writeFileSync(leaf, "");
		expect(resolvePlexusIdentity(session(leaf, AGENT_ID))).toBeUndefined();
	});
});

describe("resolvePlexusIdentityFromChain", () => {
	test("no parent: the session id alone, no agent id", () => {
		expect(resolvePlexusIdentityFromChain(ROOT_ID, () => undefined)).toEqual({
			sessionId: ROOT_ID,
		});
	});

	test("one parent hop: root is the parent, agent is the session", () => {
		expect(
			resolvePlexusIdentityFromChain(AGENT_ID, (id) =>
				id === AGENT_ID ? ROOT_ID : undefined,
			),
		).toEqual({ sessionId: ROOT_ID, agentId: AGENT_ID });
	});

	test("multi-level chain walks to the root", () => {
		const mid = "01a249ad-e3a4-7000-8000-00000000000b";
		const leaf = "01a249ad-e3a4-7000-8000-00000000000c";
		const parents: Record<string, string> = { [leaf]: mid, [mid]: ROOT_ID };
		expect(resolvePlexusIdentityFromChain(leaf, (id) => parents[id])).toEqual({
			sessionId: ROOT_ID,
			agentId: leaf,
		});
	});

	test("a self-reference stops the walk instead of looping", () => {
		expect(resolvePlexusIdentityFromChain(ROOT_ID, () => ROOT_ID)).toEqual({
			sessionId: ROOT_ID,
		});
	});

	test("a cycle stops at the depth cap", () => {
		const a = "01a249ad-e3a4-7000-8000-00000000000d";
		const b = "01a249ad-e3a4-7000-8000-00000000000e";
		const c = "01a249ad-e3a4-7000-8000-00000000000f";
		const cycle: Record<string, string> = { [a]: b, [b]: c, [c]: a };
		let calls = 0;
		const result = resolvePlexusIdentityFromChain(a, (id) => {
			calls++;
			return cycle[id];
		});
		// 8 hops max, so a pathological chain terminates; the walk stops
		// mid-cycle and still reports the session's own id as the agent.
		expect(calls).toBeLessThanOrEqual(8);
		expect(result?.agentId).toBe(a);
		expect(result?.sessionId).toBeTruthy();
	});

	test("empty or over-long ids yield no identity", () => {
		expect(resolvePlexusIdentityFromChain("", () => undefined)).toBeUndefined();
		expect(
			resolvePlexusIdentityFromChain("x".repeat(256), () => undefined),
		).toBeUndefined();
	});
});

describe("setPlexusIdentityHeaders", () => {
	test("writes both headers when an agent id is present", () => {
		const headers: Record<string, string | null> = {};
		setPlexusIdentityHeaders(headers, {
			sessionId: ROOT_ID,
			agentId: AGENT_ID,
		});
		expect(headers).toEqual({
			"x-plexus-session-id": ROOT_ID,
			"x-plexus-agent-id": AGENT_ID,
		});
	});

	test("root identity writes the session header only", () => {
		const headers: Record<string, string | null> = {};
		setPlexusIdentityHeaders(headers, { sessionId: ROOT_ID });
		expect(headers).toEqual({ "x-plexus-session-id": ROOT_ID });
		expect("x-plexus-agent-id" in headers).toBe(false);
	});

	test("no identity leaves headers untouched", () => {
		const headers: Record<string, string | null> = { a: "b" };
		setPlexusIdentityHeaders(headers, undefined);
		expect(headers).toEqual({ a: "b" });
	});

	test("root identity overwrites a stale session header", () => {
		const headers: Record<string, string | null> = {
			"x-plexus-session-id": AGENT_ID,
		};
		setPlexusIdentityHeaders(headers, { sessionId: ROOT_ID });
		expect(headers["x-plexus-session-id"]).toBe(ROOT_ID);
	});
});

describe("stampableApi", () => {
	test("openai-completions, openai-responses and anthropic-messages are stampable", () => {
		expect(stampableApi({ api: "openai-completions" } as never)).toBe(
			"openai-completions",
		);
		expect(stampableApi({ api: "openai-responses" } as never)).toBe(
			"openai-responses",
		);
		expect(stampableApi({ api: "anthropic-messages" } as never)).toBe(
			"anthropic-messages",
		);
	});

	test("apis whose adapter never fires onPayload are not stampable", () => {
		expect(stampableApi({ api: "google" } as never)).toBeUndefined();
		expect(
			stampableApi({ api: "openai-codex-responses" } as never),
		).toBeUndefined();
		expect(stampableApi(undefined)).toBeUndefined();
	});
});

describe("stampPayload", () => {
	const identity = { sessionId: ROOT_ID, agentId: AGENT_ID };

	test("adds the stamp without mutating the input", () => {
		const payload = { model: "m", messages: [] };
		const stamped = stampPayload(payload, identity) as Record<string, unknown>;
		expect(stamped.x_plexus).toEqual({
			session_id: ROOT_ID,
			agent_id: AGENT_ID,
		});
		expect(payload).toEqual({ model: "m", messages: [] });
		expect("x_plexus" in payload).toBe(false);
	});

	test("root identity stamps session_id only", () => {
		const stamped = stampPayload({}, { sessionId: ROOT_ID }) as Record<
			string,
			unknown
		>;
		expect(stamped.x_plexus).toEqual({ session_id: ROOT_ID });
	});

	test("no identity or non-object payload passes through untouched", () => {
		expect(stampPayload({ a: 1 }, undefined)).toEqual({ a: 1 });
		expect(stampPayload(null, identity)).toBeNull();
		expect(stampPayload([1], identity)).toEqual([1]);
		expect(stampPayload("str", identity)).toBe("str");
	});
});
