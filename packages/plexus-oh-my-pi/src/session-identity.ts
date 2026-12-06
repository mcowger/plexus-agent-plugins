/**
 * Session identity stamping for Plexus.
 *
 * omp gives plugins no per-request way to add request headers: provider
 * headers are static ModelRegistry state shared by parent and sub-agents, and
 * `before_provider_request` can only replace the request payload. So the
 * plugin stamps the identity into the payload itself as
 * `{ x_plexus: { session_id, agent_id } }`; Plexus reads it, strips it before
 * anything else touches the body, and groups sub-agent requests under the
 * root conversation.
 *
 * The root is the interactive session file the transcript sits in, found by
 * omp's own artifact convention: a sub-agent writes
 * `<root>.jsonl/<parent>/<agentId>.jsonl`, so the root is the nearest ancestor
 * directory whose name ends in `.jsonl` and for which `<dir>.jsonl` exists.
 * The id is the `_<uuid>` suffix of the root filename. The agent id is this
 * session's own id when it is not the root, matching Plexus's per-agent lane
 * keys (Claude Code `x-claude-code-agent-id`, Codex `thread-id`).
 *
 * Caveats:
 *   - DEPLOY ORDER MATTERS. A stamped request only groups once the Plexus
 *     server runs `takeSessionIdentity`, which reads and strips `x_plexus`
 *     before anything else touches the body. A server without it does NOT
 *     ignore the field: on the same-dialect pass-through path Plexus forwards
 *     the client body verbatim (only `model` is rewritten), so `x_plexus`
 *     would ride upstream to the provider, and a strict upstream (Anthropic
 *     direct, OpenAI) may reject the unknown top-level param with a 400.
 *     Deploy the Plexus change before releasing a plugin that stamps, or gate
 *     stamping on a server capability flag. (Untested against a real strict
 *     upstream; the passthrough-forwarding behavior is read from Plexus
 *     source.)
 *   - Stamping needs the session's file on disk. `omp --no-session` (print
 *     mode) has no session file, so `getSessionFile()` is undefined and the
 *     request goes out unstamped. Interactive and `--session-id` runs write
 *     one and stamp correctly.
 *   - Task-tool subagents write `<TaskName>.jsonl` inside the parent's
 *     artifact dir when the parent has a session file, so the root walk
 *     resolves them and each stamps its own identity: the child's own
 *     session id (a UUID, not the task-name filename) becomes its agent
 *     lane under the root. The `/tmp/omp-task-<hash>/` dir only appears in
 *     `--no-session` mode, where the parent has no session file and nothing
 *     stamps anyway. Verified live 2026-12-06 (one session, 7 requests, 1
 *     agent lane, no `x_plexus` leak).
 *   - omp's task-name label call (`generateTaskLabel`) runs outside any
 *     session handler, so it is never stamped and shows as its own tiny
 *     session whose id is the task name.
 */

import { existsSync } from "node:fs";
import path from "node:path";

import type { Model } from "@oh-my-pi/pi-ai";
import type { ReadonlySessionManager } from "@oh-my-pi/pi-coding-agent";

/** Body field Plexus strips and reads; mirrors PLEXUS_BODY_FIELD in the backend. */
const STAMP_FIELD = "x_plexus";

/** Mirrors the backend's MAX_ID_LENGTH; longer ids are dropped, not truncated. */
const MAX_ID_LENGTH = 255;

/**
 * How far the root walk goes up before giving up. Matches omp's own
 * `resolveBreadcrumbToInteractiveRoot` cap, which defends against
 * pathological layouts.
 */
const MAX_ROOT_DEPTH = 8;

/** `<file-safe-timestamp>_<id>.jsonl`, per omp's `sessionIdFromSessionPath`. */
const SESSION_FILE_ID_RE = /^[0-9T-]+Z_(.+)\.jsonl$/;

export interface PlexusSessionIdentity {
	/** Root interactive session id. */
	sessionId: string;
	/** This session's own id, present only when it differs from the root. */
	agentId?: string;
}

/**
 * Resolves the Plexus identity for a session. Returns undefined when the
 * session file or its root cannot be resolved; callers then send unstamped
 * requests rather than a wrong grouping.
 */
export function resolvePlexusIdentity(
	session: Pick<ReadonlySessionManager, "getSessionFile" | "getSessionId">,
): PlexusSessionIdentity | undefined {
	const file = session.getSessionFile();
	let current: string | undefined = file ? path.resolve(file) : undefined;
	if (current) {
		for (let depth = 0; depth < MAX_ROOT_DEPTH; depth++) {
			const parentSessionFile: string = `${path.dirname(current)}.jsonl`;
			if (!existsSync(parentSessionFile)) break;
			current = parentSessionFile;
		}
	}
	const rootId =
		current && SESSION_FILE_ID_RE.exec(path.basename(current))?.[1];
	const root = rootId && cleanId(rootId);
	const agent = cleanId(session.getSessionId());
	if (!root || !agent) return undefined;
	return root === agent
		? { sessionId: root }
		: { sessionId: root, agentId: agent };
}

/** The wire payload shape of an API that invokes `onPayload`. */
export type StampablePayloadApi =
	"openai-completions" | "openai-responses" | "anthropic-messages";

/**
 * Maps a model to a payload shape the stamp can ride on. `undefined` means
 * omp's adapter for this API never fires `onPayload`, so the request goes
 * out unstamped. `anthropic-messages` fires it on the non-transport path,
 * which is what Plexus models use; the `google` and
 * `openai-codex-responses` adapters never invoke it.
 */
export function stampableApi(
	model: Model | undefined,
): StampablePayloadApi | undefined {
	if (model?.api === "openai-completions") return "openai-completions";
	if (model?.api === "openai-responses") return "openai-responses";
	if (model?.api === "anthropic-messages") return "anthropic-messages";
	return undefined;
}

/**
 * Returns a payload with the identity stamp added, or the original payload
 * untouched when there is no identity or the payload is not a plain object.
 * Never mutates its input.
 */
export function stampPayload(
	payload: unknown,
	identity: PlexusSessionIdentity | undefined,
): unknown {
	if (
		!identity ||
		typeof payload !== "object" ||
		payload === null ||
		Array.isArray(payload)
	) {
		return payload;
	}
	const stamp: Record<string, string> = { session_id: identity.sessionId };
	if (identity.agentId) stamp.agent_id = identity.agentId;
	return { ...payload, [STAMP_FIELD]: stamp };
}

function cleanId(value: string): string | undefined {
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
