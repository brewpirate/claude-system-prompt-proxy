# system-prompt-proxy

Captures the system prompt Claude Code actually sends to the API, one file per CLI version × model, so
prompt changes can be tracked over time.

A model's account of its own prompt is not evidence. This records what the CLI puts on the wire: byte
exact, not declinable, and captured before the request is forwarded.

## How it works

`ANTHROPIC_BASE_URL` points the CLI at a local plain-HTTP proxy on loopback. The proxy records the
request's `system` field, forwards the request to `https://api.anthropic.com` with its headers (and the
CLI's own credentials) untouched, and streams the response back. The client→proxy hop is plain localhost
HTTP, so there is **no TLS interception and no certificate to install**.

It also reads the response, which is what makes the output trustworthy — see [Exclusions](#exclusions).

## Usage

```bash
bun install

bun run capture                                               # your current claude, default model set
bun run capture -m claude-opus-5                              # your current claude, one model
bun run capture --cli-version 2.1.223 -m claude-opus-5        # one pinned version
bun run capture -v 2.1.220,2.1.223 -m claude-opus-5,claude-sonnet-5
bun run capture --stride 20 --min-version 2.0.0               # sweep every 20th published version
```

**By default it captures the `claude` on your PATH** — the CLI you actually run. Reach for a version
selector only when you want a different one; at most one may be given.

`bun run capture --help` lists every flag. The ones that matter:

| Flag | Default | Purpose |
| --- | --- | --- |
| *(none)* / `--installed` | **the default** | Capture the `claude` on PATH. |
| `-v, --cli-version <v>` | — | Install and capture this published version. Repeatable or comma-separated. |
| `--latest` | — | Install and capture the newest version published to npm. |
| `--stride <n>` / `--min-version <v>` | — / `1.0.0` | Sweep every nth published version at or above a floor. |
| `-m, --model <id>` | see `--help` | Model to capture. Repeatable or comma-separated. |
| `-o, --out <dir>` | `./captures` | Output directory. |
| `--keep-excluded` | off | Also write excluded prompts under `_excluded/` as evidence. |
| `--force` | off | Re-capture runs already recorded as captured. |
| `--cwd <dir>` | a fixed empty temp dir | Working directory for the CLI run. |

Pinned versions are installed under `.versions/<v>/` and invoked from there, so your global `claude` is
never touched. They are deleted after each version unless `--keep-installs` is passed. The default path
installs nothing.

## Output

```
captures/
  manifest.json                       every run ever attempted, including the excluded ones
  2.1.223/claude-opus-5.md            one capture per CLI version × model
  _excluded/2.1.223/claude-fable-5.md only with --keep-excluded
```

Each capture is markdown with YAML frontmatter, and the body is the prompt byte for byte — no added
trailing newline, so `prompt_sha256` verifies against the file.

```markdown
---
status: "captured"
capture_date: "2026-08-10T17:13:29.087Z"
cli_version: "2.1.223"
requested_model: "claude-opus-4-5"
model_id: "claude-opus-4-5"
served_model: "claude-opus-4-5-20251101"
cc_version: "2.1.223.d54"
cc_entrypoint: "sdk-cli"
prompt_bytes: 27688
prompt_sha256: "501b69d7…"
upstream_status: 200
exclusion_reason: null
exclusion_detail: null
---
You are a Claude agent, built on Anthropic's Claude Agent SDK.
…
```

`requested_model` is what you asked for; `model_id` is what the CLI actually sent (they differ when you
pass an alias like `opus`); `served_model` is what the API reported serving. `cc_version` is the harness's
own build string, which is finer-grained than the npm version.

## Exclusions

**An unavailable model still produces a prompt.** The CLI composes and sends a full system prompt before
it learns the model does not exist, and the API answers `404 not_found_error`. Writing that prompt as
"the prompt for model X" would be a fabrication — and it is not even the normal prompt (measured: 6 KB
against 27 KB for a model that works).

So a run only becomes a capture if the API confirms it. Everything else is recorded in `manifest.json`
with a reason, and no capture file is written unless you ask for one with `--keep-excluded`:

| `exclusion_reason` | Meaning |
| --- | --- |
| `model-unavailable` | The API returned 404 / `not_found_error`: no such model, or no access from this account. |
| `upstream-error` | The API refused for another reason (auth, rate limit, overload). Nothing is proven. |
| `transport-error` | The request never reached the API. |
| `model-remapped` | The CLI resolved the requested concrete id to an unrelated model before sending. |
| `model-substituted` | The API served a different model than the request asked for. |
| `no-prompt-captured` | The CLI never sent a prompt: it failed, refused, or hit the timeout. |

A dated snapshot counts as the model it is a snapshot of (`claude-opus-5` → `claude-opus-5-20260101`),
and aliases are expected to resolve, so neither is treated as substitution.

Re-running skips successful captures but always retries exclusions — a model can become available, and a
network can come back. Use `--force` to redo everything.

## Comparing captures

Captures run in a fixed, empty working directory by default. This matters more than it looks: the working
directory is quoted inside the prompt (the Environment section and the derived memory path), so a random
temp dir changes the prompt bytes on every run. With it pinned, `prompt_sha256` is stable and an unchanged
prompt is provable without diffing.

```bash
# Did anything change between two CLI versions?
grep -h prompt_sha256 captures/2.1.22{0,3}/claude-opus-4-5.md

# What changed?
diff captures/2.1.220/claude-opus-4-5.md captures/2.1.223/claude-opus-4-5.md
```

Two caveats before trusting a diff:

- **Entrypoints are not comparable.** `cc_entrypoint=sdk-cli` (what `-p` produces) composes a different
  prompt from an interactive `cli` session. The tool warns when a run spans more than one. Compare like
  with like.
- **Captures are machine-scoped.** The prompt embeds absolute paths from the host. Compare captures taken
  on the same machine, or pass the same `--cwd` on both.

## Development

```bash
bun test           # classification rules, capture-file round-trip, version selection
bun run typecheck
```

The load-bearing logic is `judge()` in `src/capture.ts` — the decision about whether a run is admissible
evidence. Most of its cases cannot be produced on demand against the live API, so they are pinned in
`src/capture.test.ts`.
