# Agent Guide

## Repo structure

```
packages/
  plexus-models/        # host-agnostic data layer
    src/
      types.ts          # wire types (PlexusApiModel, PlexusModelDescriptor, etc.)
      convert.ts        # model fetching, conversion, compat detection
      suppress.ts       # model pattern suppression / exclusion matching
      index.ts          # barrel export
  plexus-{host}/        # one package per supported agent host
    src/
      extension.ts / plugin.ts  # entry point: commands, session refresh, auth flow
      mapper.ts         # Plexus model types → host model config shape
      config.ts / config-store.ts  # base URL / credential config I/O
      cache.ts          # model cache I/O
      log.ts            # logging (host-specific mechanism)
      constants.ts      # provider ID, env var names, timeouts (if needed)
      url.ts            # URL helpers (if needed)
    build.ts            # bundles src/ + plexus-models into dist artifact
    package.json        # declares the host manifest entry point
```

Current host packages:

| Package              | Agent                                                | Published as               |
| -------------------- | ---------------------------------------------------- | -------------------------- |
| `plexus-pi`          | [pi](https://github.com/earendil-works/pi)           | `@mcowger/pi-plexus`       |
| `plexus-oh-my-pi`    | [Oh My Pi](https://github.com/can1357/oh-my-pi)      | `@mcowger/oh-my-pi-plexus` |
| `plexus-opencode-v2` | [OpenCode](https://github.com/anomalyco/opencode) V2 | `@mcowger/opencode-plexus` |

`plexus-oh-my-pi` is a fork-specific adapter, not a variant of `plexus-pi`. Oh My Pi is a fork of pi and ships a legacy-extension compat shim, but its native extension surface has diverged enough that a shared package would be fragile long-term:

- Runtime packages are `@oh-my-pi/pi-coding-agent` / `@oh-my-pi/pi-ai`, not `@earendil-works/*`.
- The `package.json` extension manifest field is `omp` (Oh My Pi only honors `pi` as a legacy fallback).
- The built-in model registry lives in a separate `@oh-my-pi/pi-catalog` package (`getBundledModel`) rather than `@earendil-works/pi-ai/compat` (`getModel`).
- Per-model `thinkingLevelMap` was replaced by a structured `thinking` config on `Model`/`ProviderModelConfig`.
- The agent config directory defaults to `~/.omp/agent` instead of `~/.pi/agent` (profile-aware via `@oh-my-pi/pi-utils`).

Keep `plexus-pi` and `plexus-oh-my-pi` as separate packages so a change in either fork's extension API doesn't silently break the other.

## Key invariants

- `plexus-models` has **zero** imports from any host framework. It is plain TypeScript.
- Each host package imports `plexus-models` via a relative path (`../../plexus-models/src/index.ts`), not a package specifier. No build step or workspace resolution required during development.
- Host-framework imports should be `import type` unless runtime metadata/functions are required. Runtime host imports must be listed as `external` in the package `build.ts` so the end user's agent runtime resolves them.
- `dist/` artifacts are committed to the repo and are what the host agent loads. They are rebuilt automatically by the `.githooks/pre-commit` hook whenever source files change.
- The API key is stored in the host agent's own credential store. It is never written to a separate file or read from an env var at runtime (env vars are supported as an override, but not the primary storage).
- Session identity (root/agent id resolution from a parent chain, `x-plexus-*` header setting) lives in `plexus-models/src/session-identity.ts` and is shared by every host. Host packages must not import from each other's `src/`; only OMP's file-layout resolution and payload stamping stay in `plexus-oh-my-pi`.
- Both adapters recognize `PLEXUS_API_URL` and `PLEXUS_BASE_URL` for the Plexus URL; `PLEXUS_API_URL` wins when both are set. Both recognize `PLEXUS_API_KEY` for the API key.
- Configured string values may use pi-style `$VAR` or `${VAR}` interpolation. Missing referenced env vars make that config value unavailable rather than treating the template literally.

## Toolchain

Bun 1.5.0 is the only toolchain: package manager, bundler, test runner,
type checker (`bun check`), linter (`bun lint`), and formatter. Do not add
Node-based, Biome-, ESLint-, or Prettier-based tooling, and do not add the
`typescript` package (it is only needed for editor support).

```sh
bun install          # also points git at .githooks (pre-commit)
bun run test         # bun test --parallel (each file isolated), all host packages
bun check            # type check (tsconfig.json)
bun lint             # lint, type-aware rules on (bunfig [lint])
bun run ci           # check + lint + fmt --check + test, as run before publishing
bun run format       # bun fmt (writes)
bun run format:check # bun fmt --check (CI-safe, exits 1 on drift)
bun run build        # bundles all host packages
```

Always run tests with `bun run test`: a bare `bun test` shares one module registry across files, so the OMP and pi suites contaminate each other (`--parallel` runs every file in its own global).

Formatter options live in `bunfig.toml` (`[fmt]`): tabs, 80 columns,
semicolons, Prettier output style. `dist/` and `packages/deprecated/` are
excluded there. Node appears in exactly one place — the publish workflow's
`actions/setup-node` step, which is required for npm OIDC trusted publishing and
provenance (bun cannot do either yet).

## Build

```sh
bun run build
```

This bundles both host packages. Each `build.ts` produces a single output file that inlines `plexus-models` and keeps the host framework and `node:*` external.

`dist/` artifacts are committed. The `.githooks/pre-commit` hook runs `bun check`, `bun lint --staged`, `bun fmt --staged`, and the build whenever package sources are staged. Run `bun install` once after cloning; its postinstall sets `core.hooksPath`.

## Release and publishing

Publishing is automated by `.github/workflows/publish.yaml` and is triggered by pushing a `v*` Git tag. **Never run `npm publish` manually.**

To release, use the release script with the desired semantic version:

```sh
bun scripts/release.ts 1.2.3
```

The script requires a clean `main` branch, pulls the latest `origin/main`, synchronizes package versions, regenerates the oh-my-pi `models.yml` compat allowlist (`src/omp-compat-keys.ts`) from the installed OMP, creates the release commit and annotated `v1.2.3` tag, and pushes both. The pushed tag triggers GitHub Actions, which builds and publishes all plugin packages to npm using trusted publishing.

## How compat works (plexus-pi)

`detectOpenAICompletionsCompat(providerName, baseUrl)` in `convert.ts` heuristically detects the upstream provider from the provider name and base URL hostname, and returns a full `OpenAICompletionsCompat`-shaped object.

The pi mapper resolves compat in this order:

1. Heuristic detection using `pi_provider` when present, otherwise `plexus` plus the model base URL.
2. Built-in pi metadata from `pi_provider` / `pi_model` when present.
3. Plexus server overrides from `pi_options`.

`pi_options` are stored on `PlexusModelDescriptor.piOptions` and merged last, so the server's explicit values always win. When `pi_provider` / `pi_model` resolve to a built-in pi model, the mapper also copies `thinkingLevelMap` and `headers` from that built-in model.

## How the OpenCode V2 plugin works (plexus-opencode-v2)

OpenCode V2 source lives at `~/workspace/opencode` (anomalyco/opencode). Read it there, not in `node_modules` or bundled binaries.

- Entry: `Plugin.define({ id, setup(ctx) })`. OpenCode resolves directory plugins via `<dir>/server.*` or `<dir>/index.*` — `package.json` `main` is ignored — so the package ships a root `server.js` re-exporting `dist/index.js`. Configured plugin paths must be directories.
- Setup fetches `/v1/models` (falling back to cache, then a `plexus-unconfigured` placeholder) and registers a single `plexus` provider via `ctx.provider.transform`, using `aisdk:@ai-sdk/openai-compatible` (rewritten by core to `@opencode/ai/providers/openai-compatible`; per-model packages select anthropic/google).
- `ctx.integration.transform` always creates the `plexus` integration (`editor.update` creates when missing) with a key method plus a base-URL form field. It must exist: a stored plexus credential becomes the provider's `sourceConnection`, and core hides providers whose `sourceConnection` has no matching integration connection.
- `/plexus-refresh` force-refetches, calls `ctx.provider.reload()`, and reports via `ctx.session.synthetic({ resume: false })` so the model is not invoked.
- A `ctx.event.subscribe()` watcher reloads on `credential.updated` / `credential.switched`, so `/connect`, disconnect, and key rotation apply without a restart.
- The OpenCode service discards plugin stdout; logs are also appended to `<XDG_DATA_HOME|~/.local/share>/opencode/plugins/plexus/plugin.log`.
- `experimental.policies` are last-match-wins: a `plexus` allow must come after a `*` deny.

## Archived OpenCode adapter

`packages/deprecated/plexus-opencode` (V1) is preserved for reference only. Do not modify it, include it in workspace automation, or restore it to builds, tests, hooks, version sync, or publishing unless it is explicitly being unarchived.

## Auth flow

The auth flow is the responsibility of each host adapter, but the pattern is consistent:

1. User triggers the login flow (e.g. `/login plexus` in pi).
2. Extension/plugin prompts for base URL and API key.
3. Base URL is accepted as either the Plexus root or `/v1` API base, then stored as the canonical root URL in the agent's native config/auth metadata store.
4. API key is stored in the host agent's own credential store.
5. The model list is refreshed against the live Plexus server using that key — the trigger is host-specific (see the per-host refresh sections).

The pi adapter registers a native pi `Provider` (`createProvider` + `apiKey` auth with a `login` flow), so `/login plexus` (API key method) prompts for the Plexus URL and key and stores a plain `api_key` credential in `auth.json`. There is no OAuth credential: a plain credential is the only kind pi resolves when the extension is not loaded.

## How model refresh works (plexus-pi)

pi's `ModelRuntime` (the adapter's peer floor is `>=0.99.0`; developed and smoke-tested against 1.10.0) runs discovery through the provider's `refreshModels(context)` hook in two phases — a cache-restore phase (`allowNetwork: false`, with the read-only `context.stored` snapshot of `models-store.json`) and a network phase with the resolved credential — at startup, after `/login`, when `/model` opens, and from `/plexus refresh` (which delegates to `modelRegistry.refresh({ providers: ["plexus"], force: true })` and reports failures from the returned `ModelsRefreshResult`). pi publishes the returned model list in memory but never persists it; the extension persists its catalog through the generation-checked `context.publish({ persist: entry, update })` transaction (`persist: null` deletes). Note `pi update --models` builds a bare runtime without loading extensions, so it never refreshes extension providers.

pi resolves `--model` and `--list-models` right after the extension factory settles, before any network refresh. With no stored catalog (first run) and an env-var key, the async factory therefore awaits one bounded (5s) catalog fetch and registers those models up front, mirroring the OMP bootstrap; a login-stored key is only reachable from a session context, so that case still waits for the first refresh. The hook receives the resolved credential (OAuth or the `PLEXUS_API_KEY` env template); the env-var `apiKey` template is registered only when `PLEXUS_API_KEY` is set, because pi's credential resolution throws on unresolvable templates during refresh while providers without an api-key auth are skipped silently. The config-form OAuth `refreshToken(credentials, signal)` callback must accept the concrete abort signal. The legacy OAuth `modifyModels` projection is kept to rewrite per-model base URLs from the stored credential when a restored catalog predates a base-URL change.

### models.json fallback (plexus-pi)

Every successful live refresh (and startup, when a catalog is already known) mirrors the catalog into a plugin-managed `providers.plexus` entry in pi's `models.json` (`src/models-file.ts`), so `pi --no-extensions` still sees the models. The entry is marked with a `// managed-by: @mcowger/pi-plexus` comment line above its key; an unmarked `providers.plexus` is never overwritten, and edits go through `jsonc-parser` so the rest of the file (comments, other providers) is preserved. Rows are reduced to pi's documented model fields because one schema error makes pi drop every custom provider in the file. The entry carries `apiKey: "${<apiKeyEnv>}"` (default `PLEXUS_API_KEY`) for env-only setups; a key stored by `/login plexus` is a plain `api_key` credential that pi resolves for any provider id. With the extension loaded, its live models and auth take precedence over the file. A write failure is only logged.

## How model refresh works (plexus-oh-my-pi)

The OMP extension does not use `fetchDynamicModels`: OMP processes started with `--no-extensions`/`--no-tools` never load it, so dynamic discovery would leave them with no Plexus models. Instead, every refresh (session start, `/plexus refresh`, `/plexus short-names`, login) fetches and maps the catalog, materializes it into OMP's native `models.yml` as a plugin-managed `providers.plexus` block (`src/models-file.ts`, preserving all other keys/comments), then unregisters and re-registers the same rows as static models — `unregisterProvider()` forces a static reload past the mtime gate, and the runtime static overlays shadow the file rows while keeping per-model `baseUrl`s (anthropic-messages and judge rows). A write failure (e.g. a hand-written `providers.plexus` block, which the writer refuses to overwrite) warns once but registration still proceeds; a fetch failure leaves the live registration and the file untouched, and an empty catalog writes an empty block and registers auth-only, leaving zero Plexus models. At startup the extension registers the block's rows before any network call and rewrites the block (no network) when its base URL or auth config is stale. OMP loads `models.yml` regardless of extension/tool flags, so extension-less helpers see the models — but session stamping only happens in processes that loaded the extension.

With no block yet (first run, or an upgrade from a release that used `fetchDynamicModels`), the async factory awaits one refresh (5s timeout) when an env-var key resolves, because OMP resolves the configured default model before `session_start`; without rows, a Plexus-only setup exits with `Model "plexus/..." not found`. A login-stored key is only reachable from a session context, so that case still waits for `session_start`.

The file schema is stricter than runtime registration, and one schema error disables every custom provider in `models.yml`. So the writer keeps only compat keys in `src/omp-compat-keys.ts` (generated from the installed OMP schema by `packages/plexus-oh-my-pi/scripts/generate-omp-compat-keys.ts`, which `scripts/release.ts` runs on every release; a test fails if the committed list drifts from the installed OMP between releases) and drops the resolved `toolStrictMode: "mixed"`. The live rows keep the full compat. After each write the extension checks `ctx.modelRegistry.getError()`; a plexus schema error restores the previous file and warns.

## Adding a new host

1. Create `packages/plexus-{host}/`.
2. Write `src/mapper.ts` — translate `PlexusApiModel` (from `plexus-models`) to the host's model config shape. Import host types as `import type` only.
3. Write `src/plugin.ts` (or `extension.ts`) — wire up the host's plugin/extension API. Use `fetchPlexusModels` from `plexus-models` for the HTTP call; call your mapper to produce host-compatible model objects.
4. Write `src/cache.ts`, `src/log.ts`, and any config helpers — use the host's own APIs for file paths and credential storage. Copy from an existing host adapter and replace host-specific helpers.
5. Write `package.json` — set the host's manifest field and `files`. Add the required host packages as `dependencies` or `peerDependencies`.
6. Write `build.ts` — copy from an existing host adapter, adjusting the externals list for the new host's packages.
7. Import `plexus-models` via relative path: `"../../plexus-models/src/index.ts"`.
8. Update `scripts/sync-versions.ts` (`PACKAGES` array) to include the new package.
9. Update `scripts/release.ts` to stage the new `package.json` in the release commit.
10. Update `.github/workflows/publish.yaml` to add a publish step for the new package.
11. Add the package to the root workspace and the source glob in `.githooks/pre-commit`.

## Plexus API shape

The `/v1/models` endpoint returns an OpenRouter-style list. Key fields that drive behavior:

| Field                      | Effect                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `preferred_api`            | String or array. First recognized value maps to the canonical API dialect (`openai-completions`, `anthropic-messages`, `google-generative-ai`, `openai-responses`)                                                                                                                                                                                                                                                                                                                           |
| `supported_parameters`     | Presence of `reasoning`, `include_reasoning`, or `reasoning_effort` sets `reasoning: true`                                                                                                                                                                                                                                                                                                                                                                                                   |
| `pricing.tiers`            | Alternate per-token rates above `input_tokens_above`; mapped to pi `cost.tiers`                                                                                                                                                                                                                                                                                                                                                                                                              |
| `pi_provider` / `pi_model` | Stored as `piProvider` / `piModel`; pi uses them for built-in model metadata lookup and better compat heuristics                                                                                                                                                                                                                                                                                                                                                                             |
| `pi_options`               | Compat overrides that take precedence over heuristic and built-in detection (pi adapter only)                                                                                                                                                                                                                                                                                                                                                                                                |
| `reasoning_options`        | `type: "effort"` values are carried as `descriptor.effortValues`. For the OpenAI dialects they become the thinking ladder (explicit `thinking` in OMP, identity `thinkingLevelMap` in pi) and win over the host's built-in catalog entry when both exist: the server is authoritative for the plexus deployment (e.g. `muse-spark-1.3` caps at `xhigh` on the server while OMP's catalog offers `max`). Without either, the host derives a generic ladder that can cap below the server tier |

Models with a falsy `id` are silently skipped. Missing `architecture` or `pricing` fields fall back to safe defaults.
