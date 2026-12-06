# Session identity for the Pi and OpenCode plugins

Status: **not started.** The Oh My Pi plugin (`plexus-oh-my-pi`) stamps a
session identity into every Plexus request so sub-agents group under one
conversation in the Plexus Sessions page. Pi and OpenCode are held until omp is
settled; omp now is, so this is the remaining plugin work.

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
implementation: root resolution, id cleaning, and the stamp shape.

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

## What each host offers

Verified against the installed type packages, not assumed.

### Pi (`plexus-pi`, `@earendil-works/pi-coding-agent` 0.99.0)

Pi is the easier of the two because it has a **real per-request header hook**:

- `before_provider_headers` — `ExtensionHandler<BeforeProviderHeadersEvent>`,
  where the event is `{ type, headers: ProviderHeaders }` and the handler may
  mutate `headers`. This means Pi can send the identity as the **explicit
  headers** (`x-plexus-session-id` / `x-plexus-agent-id`) that Plexus already
  honors, with **no body stamp and no passthrough risk at all**. This is the
  preferred route for Pi.
- `before_provider_request` — already used by the plugin for service-tier and
  thinking injection; it can replace the payload, so a body stamp is also
  possible here if headers are ever unavailable.
- `ctx.sessionManager` is a `ReadonlySessionManager` exposing `getSessionId()`,
  `getSessionFile()`, and `getHeader(): SessionHeader | null`, so the same
  root-walk logic as omp applies. `SessionHeader` carries `parentSession`.
- The plugin already has a `before_provider_request` handler
  (`packages/plexus-pi/src/extension.ts`) and a `session_start` handler, so the
  wiring points exist.

Recommended approach for Pi: prefer `before_provider_headers` to set the two
`x-plexus-*` headers. Fall back to the body stamp only if the header hook proves
unavailable on some path. Reuse the root-walk/id logic from
`plexus-oh-my-pi/src/session-identity.ts`.

### OpenCode (`plexus-opencode-v2`, `@opencode/plugin` 2.0.26, V2 API)

OpenCode V2 exposes per-session hooks but **no header-mutation hook**:

- `ctx.session.hook("http.request", handler)` — the event is
  `SessionHttpRequest { sessionID, agent, model, kind, request: Request }`. The
  `request` is a `Request`; its headers are not a separately mutable map on the
  event, so injecting headers here is not straightforward.
- `ctx.session.hook("context", ...)` and `"compaction"` mutate
  `event.options` (request options), already used for service tier and context
  budget. Whether these can carry a header or a body field needs confirmation.
- Sessions carry `parentID` in the schema (`@opencode/schema`
  `session-event.d.ts`), and `ctx.session.get({ sessionID })` is available, so a
  parent/root id can be derived — but the exact shape returned by `session.get`
  in the running OpenCode build is **not yet verified**.
- The plugin's existing hooks are scoped to the plexus provider
  (`plexusScope = { providerID: PLEXUS_PROVIDER_ID }`), which is the right place
  to add identity injection.

Recommended approach for OpenCode: first confirm whether the `context`/
`compaction` hook options or the `http.request` `Request` can carry either the
`x-plexus-*` headers or a body field. If a body field is the only option, the
deploy-order requirement above applies in full. If headers are reachable, prefer
them. Do not ship until a live OpenCode run confirms grouping, the same way omp
was verified.

## Shared work regardless of host

1. **Extract the identity logic.** `plexus-oh-my-pi/src/session-identity.ts`
   (root walk, `cleanId`, `stampPayload`) is host-agnostic apart from the
   `ReadonlySessionManager` type and the `stampableApi` gate. Consider moving it
   to `plexus-models` or a shared internal package so Pi and OpenCode reuse it
   instead of copying. Note the repo rule that host packages import
   `plexus-models` by relative path, and `plexus-models` must stay free of host
   framework imports — so a shared module must not import pi/opencode types.
2. **Per-host stampable-api gate.** omp only fires `onPayload` for
   `openai-completions`, `openai-responses`, and `anthropic-messages`. Confirm
   which APIs Pi and OpenCode actually put on the wire for Plexus models before
   assuming the stamp (or headers) reach them.
3. **Tests.** Each host package has colocated `*.test.ts` files run by
   `bun test`. Add identity tests mirroring
   `plexus-oh-my-pi/src/session-identity.test.ts` and
   `extension-session-stamp.test.ts`.
4. **Live verification.** Reproduce the omp verification: run the host against a
   dev Plexus with a task/subagent spawn, confirm one session with the expected
   agent lanes, and confirm no `x_plexus` leak into upstream bodies.

## Out of scope until omp is confirmed in production

- The `x-plexus-*` header path is already honored by Plexus, so a host with a
  header hook (Pi) needs no server change beyond the already-planned
  `takeSessionIdentity` deploy.
- Do not unarchive or touch `packages/deprecated/plexus-opencode` (V1).
