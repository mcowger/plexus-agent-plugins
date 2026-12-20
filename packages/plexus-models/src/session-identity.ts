/**
 * Host-agnostic session identity for Plexus.
 *
 * Plexus groups sub-agent requests under the root conversation using a root
 * session id plus the session's own agent id. Hosts that expose a parent-link
 * chain (pi's `parentSession` header, OpenCode's `parentID`) resolve the
 * identity with `resolvePlexusIdentityFromChain` and send it as the
 * `x-plexus-*` request headers via `setPlexusIdentityHeaders`.
 *
 * DEPLOY ORDER MATTERS. A Plexus server that predates `takeSessionIdentity`
 * does not read these headers, so sub-agent requests would each group as their
 * own session. Headers never leak into the request body, so there is no
 * passthrough risk, only missing grouping.
 */

/** Mirrors the backend's MAX_ID_LENGTH; longer ids are dropped, not truncated. */
const MAX_ID_LENGTH = 255;

/**
 * How far the root walk goes up before giving up; defends against
 * pathological layouts.
 */
export const MAX_ROOT_DEPTH = 8;

export interface PlexusSessionIdentity {
	/** Root interactive session id. */
	sessionId: string;
	/** This session's own id, present only when it differs from the root. */
	agentId?: string;
}

/** Trims an id and drops it when empty or over the backend's length cap. */
export function cleanId(value: string): string | undefined {
	const trimmed = value.trim();
	return trimmed.length > 0 && trimmed.length <= MAX_ID_LENGTH
		? trimmed
		: undefined;
}

/** Header names Plexus honors (see the backend's session-identity util). */
export const PLEXUS_SESSION_HEADER_NAME = "x-plexus-session-id";
export const PLEXUS_AGENT_HEADER_NAME = "x-plexus-agent-id";

/**
 * Resolves the Plexus identity from a parent-link chain instead of the file
 * layout: pi records `parentSession` in the session header and OpenCode
 * exposes `parentID` via `session.get`, so those hosts walk the chain to the
 * root themselves. The root is the top of the chain; the agent id is the
 * session's own id whenever it differs from the root. `undefined` means
 * stamping is off. `getParent` returns the parent session id or undefined;
 * it is called at most MAX_ROOT_DEPTH times.
 */
export function resolvePlexusIdentityFromChain(
	sessionId: string,
	getParent: (id: string) => string | undefined,
): PlexusSessionIdentity | undefined {
	const agent = cleanId(sessionId);
	if (!agent) return undefined;
	let root = agent;
	let current: string | undefined = agent;
	for (let depth = 0; depth < MAX_ROOT_DEPTH; depth++) {
		const parent = getParent(current);
		const cleaned = parent ? cleanId(parent) : undefined;
		if (!cleaned || cleaned === current) break;
		current = cleaned;
		root = cleaned;
	}
	return root === agent
		? { sessionId: agent }
		: { sessionId: root, agentId: agent };
}

/**
 * Sets the Plexus identity headers on a mutable header record. Only writes
 * when the identity is present and the record is an object; values are
 * overwritten so a stale identity can never survive a session switch.
 */
export function setPlexusIdentityHeaders(
	headers: Record<string, string | null>,
	identity: PlexusSessionIdentity | undefined,
): void {
	if (!identity || typeof headers !== "object" || headers === null) return;
	headers[PLEXUS_SESSION_HEADER_NAME] = identity.sessionId;
	if (identity.agentId) {
		headers[PLEXUS_AGENT_HEADER_NAME] = identity.agentId;
	}
}
