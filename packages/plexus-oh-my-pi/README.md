# @mcowger/oh-my-pi-plexus

Oh My Pi extension that exposes models from a self-hosted [Plexus](https://github.com/mcowger/plexus) AI proxy as a first-class `plexus` provider.

## Install

```sh
cd ~/.omp/agent/extensions
npm install @mcowger/oh-my-pi-plexus
```

Restart Oh My Pi after installing or changing extension configuration.

## Setup

1. Run `/login plexus` and enter the Plexus base URL (root URL or a URL ending in `/v1`) and API key.
2. Run `/plexus refresh` to fetch the model list and write it to `models.yml`, or let Oh My Pi save it automatically at session start.
3. Pick a model with `/model` or `/models`.

`/plexus status` reports the effective base URL, whether auth is available, the catalog state, the models file path, and the short-names setting without exposing credentials. `/plexus short-names [on|off]` toggles short model names and refreshes the catalog.

## Configuration

Non-secret settings live in Oh My Pi's agent directory:

```text
~/.omp/agent/extensions/plexus/config.json
# or <agent-dir>/extensions/plexus/config.json when PI_CODING_AGENT_DIR is set
# or the active profile's agent directory when using OMP_PROFILE / PI_PROFILE
```

Credentials stay in Oh My Pi's credential store (`agent.db`).

### `apiKeyEnv`

By default the extension registers `PLEXUS_API_KEY` as a native config-key override when it is set. OMP resolves that override before saved credentials; when the variable isn't set, it uses the host credential resolver. Set `apiKeyEnv` to the **name** of a different environment variable to use a client-specific key. The value is the variable name, not the key and not a `$VAR` template.

```json
{
	"baseUrl": "https://plexus.example.com",
	"apiKeyEnv": "AIHOME_OMP_API_KEY"
}
```

Then export the named variable in the environment that launches Oh My Pi:

```sh
export AIHOME_OMP_API_KEY=...
omp
```

### API key precedence

| `apiKeyEnv` omitted (default)                               | `apiKeyEnv` set                                                                                    |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| registered `PLEXUS_API_KEY` env override → host credentials | only the named environment variable; authoritative over the stored credential and `PLEXUS_API_KEY` |

An explicit `apiKeyEnv` is authoritative even when it names `PLEXUS_API_KEY`. Saved credentials remain stored; remove `apiKeyEnv` to restore the default precedence.

### `useShortNames`

Set `useShortNames` to `true` to show each model's server-advertised short name as its display name. It applies to chat models only; judge (decision) models keep their full names. It defaults to `false`.

```json
{
	"baseUrl": "https://plexus.example.com",
	"useShortNames": true
}
```

Toggle it without restarting with `/plexus short-names [on|off]` (no argument toggles). The command saves the setting and refreshes the catalog.

### Native login

`/login plexus` is available when no environment key override is active. While `apiKeyEnv` or `PLEXUS_API_KEY` supplies a key, the extension omits the login provider so OMP treats that key as authoritative for Messages, Responses, and Chat Completions. Registering both would let saved login credentials replace the environment key on Messages requests. Configure the base URL in `config.json` or through `PLEXUS_API_URL` / `PLEXUS_BASE_URL` while using an environment key.

If the named variable is missing or empty at startup, the extension fails to load. Set the variable in the environment that launches OMP or remove `apiKeyEnv`, then restart; native login cannot repair the environment setting.

### Missing / empty / invalid

When `apiKeyEnv` is set:

- If the named variable is missing, empty, or whitespace-only, the extension reports an error naming the variable (never its value) and does not fall back to a stored credential or `PLEXUS_API_KEY`.
- If the value is not a valid environment-variable name (must match `[A-Za-z_][A-Za-z0-9_]*`), the extension reports a generic invalid-`apiKeyEnv` error without echoing the input.

Environment variables and config are read when Oh My Pi starts. Editing `config.json` or the named variable requires a restart; reloading the extension does not re-read the process environment.

## Models file (`models.yml`)

On every refresh the extension materializes its catalog into Oh My Pi's
native `<agent-dir>/models.yml` as a plugin-managed `providers.plexus`
block (base URL, auth config, and the mapped models, including judge rows).
Oh My Pi loads `models.yml` even when extensions are disabled, so processes
started as `omp --no-extensions` or `omp --no-tools` — such as tool-spawned
model helpers — still see the Plexus models. When the extension is loaded it
registers the same rows directly, which shadow the file's copies.

Session stamping (root session/agent identity on Plexus requests) only
happens when the extension loads; `--no-extensions` helpers use the models
from `models.yml` without stamping.

If you hand-write your own `providers.plexus` block in `models.yml`, the
extension refuses to overwrite it: refresh still registers the live catalog
but warns that the file was not updated. Remove your hand-written block to
let the extension generate it again.

The file copy only carries compat settings `models.yml` accepts; the
extension's live rows keep the full set. If Oh My Pi rejects a generated block,
refresh restores the previous file and warns, so your other custom providers
keep loading.

## Decisions judge models

Plexus aliases advertised with `type: decisions` are discovered as OMP judge
models, not chat models. Configure `modelRoles.judge` as `plexus/<alias>` and
use `omp models --kind judge` to list them. Judgments use the Plexus
`/v1/systemone` endpoint and the same credential as chat requests.

After upgrading the extension, restart OMP and run `/plexus refresh` to replace
the cached catalog. The Plexus server must expose the Decisions alias in
`/v1/models` and support `/v1/systemone`.

## Reasoning off

When a model advertises `off`, the plugin maps it to `reasoning.effort: "none"`
for Responses and `reasoning_effort: "none"` for standard Chat Completions.
Provider-specific Chat Completions formats, Anthropic Messages, and Gemini
keep OMP's native disable behavior. `omp models` lists only enabled effort
levels; select off with `/effort` or `--thinking off`.

## Extended context and pricing

After upgrading the extension, restart OMP and run `/plexus refresh` to refresh
the model catalog in `models.yml`. For a model with a Plexus pricing breakpoint below
its advertised context window, OMP normally uses that breakpoint as the window
when extended context is off. Use `/extended-context on`, `/extended-context
off`, or `/extended-context status` to select or inspect the setting. Models
without a breakpoint, or with a smaller provider window, keep their window.
Explicit model window overrides still take precedence. An OMP per-model
compaction threshold beyond the standard window can also opt that model into
its extended window, even when the global toggle is off. Idle compaction is
independent of the extended-context toggle.

This is not a strict billing ceiling: an individual request can jump past the
maintenance threshold, and provider token accounting can differ. OMP supports
one long-context price tier in its cost estimator; if Plexus advertises multiple
tiers, OMP estimates using the first breakpoint and cannot accurately estimate
requests in later tiers. Missing Plexus rates use the existing zero/default
conversion and should not be treated as authoritative prices.

## Notes

- Refresh fetches `/v1/models`, writes the mapped catalog to `models.yml`, and registers it as static models; `/plexus refresh` also rebinds the selected Plexus model to its refreshed metadata without changing the selection. OMP retains its configured thinking selection, including `auto`. If the selected model is no longer advertised, it remains selected until you choose another model.
- `PLEXUS_API_URL` / `PLEXUS_BASE_URL` override the stored base URL, and `PLEXUS_SUPPRESS_MODELS` / `PLEXUS_EXCLUDE_MODELS` suppress models. See the repository README for details.
