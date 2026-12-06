/**
 * Session identity for Plexus: resolves a session's root conversation id and
 * own agent id from OpenCode's session parentID chain, and sets the
 * `x-plexus-*` request headers.
 *
 * OpenCode exposes the hierarchy through `session.get` (`SessionInfo.parentID`,
 * set for sub-agent sessions by the core task tool), so the root is the top of
 * the parentID chain. The shared walk and header logic live in
 * `plexus-oh-my-pi/src/session-identity.ts`; that module is type-only-safe to
 * import here because its runtime imports are `node:fs`/`node:path` only.
 *
 * Caveat: DEPLOY ORDER MATTERS for the headers too. A Plexus server that
 * predates `takeSessionIdentity` does not read these headers, so sub-agent
 * requests would each group as their own session. Headers never leak into the
 * request body, so there is no passthrough risk — only missing grouping.
 */

import {
	resolvePlexusIdentityFromChain,
	type PlexusSessionIdentity,
	setPlexusIdentityHeaders,
} from "../../plexus-oh-my-pi/src/session-identity.ts";

/**
 * Resolves the Plexus identity for a session by walking its parentID chain to
 * the root. `getParent` returns the parent session id or undefined; it is
 * called at most MAX_ROOT_DEPTH times (the shared walk enforces the cap).
 */
export function resolveIdentity(
	sessionId: string,
	getParent: (id: string) => string | undefined,
): PlexusSessionIdentity | undefined {
	return resolvePlexusIdentityFromChain(sessionId, getParent);
}

export { setPlexusIdentityHeaders };
export type { PlexusSessionIdentity };
