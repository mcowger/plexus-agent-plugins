import { describe, expect, test } from "bun:test";
import {
	resolvePlexusIdentityFromChain,
	setPlexusIdentityHeaders,
} from "./session-identity.ts";

const ROOT_ID = "01a2495c-8f42-75a7-9bc8-75d3a941f287";
const AGENT_ID = "01a249ad-e3a4-7000-8000-00000000000e";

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
