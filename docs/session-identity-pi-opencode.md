# Session identity for the Pi and OpenCode plugins

Status: **implemented for Pi and OpenCode, pending live verification.** The Oh
My Pi plugin (`plexus-oh-my-pi`) stamps a session identity into every Plexus
request body. Pi and OpenCode instead send the same identity as
`x-plexus-*` **headers** — both hosts have a real per-request header hook, so
neither needs a body stamp and neither carries the passthrough risk. What is
left is a live run against a dev Plexus (see "Live verification" below).

## The contract (already implemented for omp)

The plugin adds a body field to each Plexus request:

```json
{
	"x_plexus": { "session_id": "<root uuid>", "agent_id": "<this agent's uuid>" }
}
```

- `session_id` is the **root** conversation id.
- `agent_id` is the current session's own id, present only when it differs from
  the root (i.e. for a sub-agent). Absent on the root session.

Plexus reads and **strips** this field in `takeSessionIdentity`
(`packages/backend/src/utils/session-identity.ts` in the plexus repo) before
anything else touches the body, on all four inference routes
(`chat`, `gemini`, `messages`, `responses`). An explicit
`x-plexus-session-id` / `x-plexus-agent-id` header still outranks the stamp.

See `packages/plexus-oh-my-pi/src/session-identity.ts` for the reference
implementation of root resolution and the stamp shape, and
`packages/plexus-models/src/session-identity.ts` for id cleaning.

## Deploy order is a hard requirement

A plugin that stamps is only safe against a Plexus server that runs
`takeSessionIdentity`. A server without it does **not** ignore the field: on the
same-dialect pass-through path Plexus forwards the client body verbatim (only
`model` is rewritten), so `x_plexus` would ride upstream to the provider, and a
strict upstream (Anthropic direct, OpenAI) may reject the unknown top-level
param with a 400.

**Deploy the Plexus change before releasing any plugin that stamps**, or gate
stamping on a server capability flag. This applies to Pi and OpenCode exactly as
it applied to omp.

## What each host offers (implemented)

Verified against the installed type packages and the host sources.

### Pi (`plexus-pi`, `@earendil-works/pi-coding-agent` 0.99.0)

Pi has a **real per-request header hook**, which is what the plugin uses:

- `before_provider_headers` — `ExtensionHandler<BeforeProviderHeadersEvent>`,
  where the event is `{ type, headers: ProviderHeaders }` and the handler may
  mutate `headers` in place (the return value is ignored; a `null` value
  deletes a header). The plugin sets `x-plexus-session-id` and
  `x-plexus-agent-id` here, scoped to the plexus provider via `ctx.model`.
  **No body stamp, no passthrough risk.**
- Identity resolution happens in `session_start`: pi records
  `parentSession` in the session header for child sessions, so the plugin
  resolves the root from that single link (an ancestor chain beyond one hop is
  opaque to the session's own header, so a grandchild's root is its parent —
  pi's own header only names the immediate parent).
- `ctx.sessionManager` exposes `getHeader(): SessionHeader | null` with
  `parentSession`, alongside `getSessionId()`.
- The header hook fires for every provider request, including compaction and
  title-generation calls, so all of a session's Plexus traffic carries the
  identity.

Implementation: `packages/plexus-pi/src/extension.ts` (`session_start`
resolution + `before_provider_headers` handler), tests in
`extension.test.ts` ("session identity headers").

### OpenCode (`plexus-opencode-v2`, `@opencode/plugin` 2.0.26, V2 API)

OpenCode V2 has a header-mutation hook too — an earlier revision of this doc
wrongly said it did not:

- `ctx.session.hook("model.request", handler)` — the event is
  `SessionModelRequest { sessionID, agent, model, kind, baseURL?, headers }`
  with a **mutable `headers: Record<string, string>`**. The plugin sets the
  two `x-plexus-*` headers here, scoped to the plexus provider
  (`plexusScope = { providerID: PLEXUS_PROVIDER_ID }`). **No body stamp.**
- `session.get` returns `SessionInfo` with an optional `parentID`, set for
  sub-agent sessions by the core task tool (`packages/core/src/tool/plugin/
subagent.ts` in the opencode repo). The plugin walks the parentID chain to
  the root, capped and cycle-safe, and caches the resolution per session; a
  session that cannot be read (deleted mid-flight) leaves the request
  unstamped rather than guessing.
- `http.request` also exists (`SessionHttpRequest` with a `Request`), but
  `model.request` is the cleaner header surface; `http.request` remains used
  for service-tier body injection.

Implementation: `packages/plexus-opencode-v2/src/plugin.ts`
(`resolveSessionRoot` + `model.request` hook) and `src/session-identity.ts`
(thin wrapper over the shared chain walk), tests in `plugin.setup.test.ts`
("session identity headers").

## Shared identity logic

The chain walk, id cleaning, and header setting live in
`packages/plexus-models/src/session-identity.ts`
(`resolvePlexusIdentityFromChain`, `setPlexusIdentityHeaders`,
`PLEXUS_SESSION_HEADER_NAME`/`PLEXUS_AGENT_HEADER_NAME`), re-exported from the
`plexus-models` barrel. The module has no imports, so it respects the
host-free rule, and Pi, OpenCode and Oh My Pi all consume it through
`plexus-models` rather than reaching into each other's packages. Only the
OMP-specific parts (file-layout root resolution, `stampPayload`) remain in
`packages/plexus-oh-my-pi/src/session-identity.ts`.

## Live verification (remaining)

Reproduce the omp verification for each host: run it against a dev Plexus with
a task/subagent spawn, confirm one session with the expected agent lanes in
the Sessions page, and confirm the `x-plexus-*` headers arrive (they are
headers, so there is no body to leak into). The Plexus-side
`takeSessionIdentity` deploy is **not** required for the header path — Plexus
already honors explicit `x-plexus-*` headers — but grouping still needs a
server whose Sessions page keys on them.

## Out of scope

- Do not unarchive or touch `packages/deprecated/plexus-opencode` (V1).
