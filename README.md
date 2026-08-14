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
| `-o, --out <dir>` | `./capture/sdk` (`./capture/cli` with `--interactive`) | Output directory. |
| `--interactive` | off | Capture the interactive TUI (`cc_entrypoint=cli`) via tmux instead of `-p` (`sdk-cli`). |
| `--keep-excluded` | off | Also write excluded prompts under `_excluded/` as evidence. |
| `--keep-tools` | off | Also write each capture's tool definitions JSON alongside the `.md`. |
| `--force` | off | Re-capture runs already recorded as captured. |
| `--cwd <dir>` | a fixed empty temp dir | Working directory for the CLI run. |

Pinned versions are installed under `.versions/<v>/` and invoked from there, so your global `claude` is
never touched. They are deleted after each version unless `--keep-installs` is passed. The default path
installs nothing.

**Interactive captures are a second corpus, not more rows in the first.** The `cli` entrypoint
composes a different prompt family from `-p` (measured at 2.1.223: interactive still opens
"You are Claude Code…", the identity line the sdk family dropped at 1.0.128), so `--interactive`
defaults to its own tree (`./capture/cli`, own manifest) and `diff` refuses to compare across the
two. Requires `tmux` on PATH; the TUI runs in a detached session, dialogs (folder trust, theme)
are answered automatically, and completion is signalled by the proxy, not the screen.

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
own build string, which is finer-grained than the npm version. `system_block_bytes` preserves the wire
partition (the `system` field is an array of blocks; the body flattens it), `tools_sha256` / `tool_count`
fingerprint the request's tool definitions — the second instruction channel — and `cc_attestation` /
`cc_workload` record extra billing-header markers (an attestation token appearing is the early warning
that base-URL interception may become server-verified).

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

Every exclusion's `exclusion_detail` names the exact bail that fired (which screen, how many submit
attempts, what the API answered) — and for on-screen failures it quotes the final screen, so fixing a
new TUI variant is usually one `SCREEN_RULES` row in `src/capture.ts`.

Re-running skips successful captures but always retries exclusions — a model can become available, and a
network can come back. Use `--force` to redo everything. Whether a `model-remapped` exclusion is worth
retrying is era-dependent; see `docs/entrypoint-eras.md` for the measured map of which models each
CLI era's interactive mode can actually reach.

## The interactive driver

`--interactive` drives the real TUI through tmux. Every screen the TUI shows is either matched by a
rule in `SCREEN_RULES` (trust dialog, onboarding, login, input box) or triggers a fast bail that
records the screen itself — never a silent 120s timeout. The driver's failure classes, all bounded
and cause-tagged in the manifest:

| outcome | typical cost | notes |
| --- | --- | --- |
| capture | ~5s | submit → prompt-bearing request within ~200ms |
| `model-remapped` | ~4s | catalog resolved the id to something else; judge blocks the poison |
| login screen | ~2s | credential/identity race; heals on retry (see Docker sandbox below) |
| dialog loop | ~10s | a dialog ignoring Enter is re-answered, then escalated to option-select (`1` + Enter), then bailed with the screen quoted |
| unrecognized screen | ≤15s | no rule matched a stable pre-submit screen; the bail quotes it |
| prompt-less stall | ≤30s | submits re-pressed every 10s (old TUIs' paste heuristics can eat the first Enter); bail counts the attempts |

Every run appends a full-verbosity, timestamped stream to `<out>/capture.log` regardless of
`--debug` (the flag only controls the terminal), and the manifest is written after every cell, so an
interrupted sweep never loses completed records.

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
- **Captures are machine-scoped only at the edges.** User-level paths are isolated away (see below), but
  the prompt still embeds the OS/kernel version string, and the scratch paths live under the platform
  temp dir (`/tmp` on Linux, per-user on macOS). Cross-machine diffs work between like platforms;
  cross-platform ones need those lines normalized first.

### Querying the whole corpus

Grep and diff answer questions about two files. For questions about all of them — *which models carry this
rule right now, when did that sentence disappear, what does this model lack that its siblings have* — build
the research database:

```bash
bun run corpus/ingest.ts                        # index every capture (~25s), idempotent
bun run corpus/query.ts absent claude-opus-5    # set difference: what siblings have and it lacks
```

It is an index over the captures, not a replacement: delete it and it rebuilds from the files. See
[`corpus/README.md`](corpus/README.md).

## Isolation

A capture must measure the CLI version and the model — nothing else. The predecessor of this tool ran
from a real repo with a real HOME, and its captures embedded the global `~/.claude/CLAUDE.md` verbatim
plus live `git status` output that changed as the sweep wrote its own files. Both are prompt
contamination: bytes that vary for reasons unrelated to what is being measured.

Every run is therefore isolated on three fronts:

- **Scratch cwd** — a fixed, empty directory under the temp dir, so no project state (CLAUDE.md, git,
  settings) exists to be composed in. A user-supplied `--cwd` overrides this deliberately.
- **Scratch HOME** — `$HOME` points at a fixed directory that is wiped and re-seeded per run, so global
  settings, memory, plugins, and the real home path cannot reach the prompt. Only two things are seeded:
  an onboarding marker, and a copy of `~/.claude/.credentials.json` so the CLI can authenticate. If the
  CLI refreshes the OAuth token mid-run, the refreshed file is written back to the real location.
- **Environment allowlist** — the CLI child inherits nothing except `PATH`, `TERM`, locale, and the
  `ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN` auth variables. Stray `ANTHROPIC_*` / `CLAUDE_*` variables
  cannot alter the composed prompt, and the nested-session markers that make newer CLIs refuse to start
  inside another Claude Code session are never present. `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` is
  always set, so runtime feature flags cannot be fetched mid-run — combined with the empty flag cache in
  the scratch HOME, flag-gated sections are structurally absent and "baseline" is exact.

Isolation is checked, not assumed: if a captured prompt still contains the real home path or a
`gitStatus:` block, the run summary carries a WARNING — that means a CLI version found a route to host
state that isolation does not cover yet, and the route should be closed.

### Docker sandbox

`sandbox/capture-in-docker.sh` runs the whole tool — proxy, npm installs, CLI — inside a container. This
is a *security* boundary more than a fidelity one: a version sweep npm-installs dozens of historical CLI
builds, each with postinstall-script rights, and that trust belongs in a throwaway filesystem rather than
on the host. Only the repo, the credentials file, the account-identity keys of `~/.claude.json`
(mounted read-only; the tool seeds `oauthAccount`/`userID` into each scratch HOME — without them,
2.0.x-era TUIs intermittently show the login screen despite valid credentials), and outbound HTTPS
cross the boundary.

```bash
bun install                                                # once; node_modules is mounted in
sandbox/capture-in-docker.sh --cli-version 2.1.223 -m claude-opus-5
sandbox/capture-in-docker.sh --stride 20 --min-version 2.0.0
```

There is no `claude` on the container's PATH, so the default `--installed` selection cannot work in the
sandbox — always pass a version selector. Container and host captures are byte-identical except for the
`OS Version` line, which reports the container engine's kernel (measured: a 3-byte `linuxkit` vs host
kernel difference). Captures taken all-host or all-container hash-compare cleanly; don't mix the two.

## Analysing a corpus

Every script reads `./capture/sdk` by default and takes `-m <model>` where a model lens applies
(default `claude-opus-5`).

| script | question it answers |
| --- | --- |
| `bun run diff` | what exactly differs between two captures |
| `bun run report` | which sections/tools changed at each version transition |
| `bun run lineage` | which content survives across releases, and how edited |
| `bun run tools` | how the tool definitions evolved → `docs/tools.md` |
| `bun run releases` | version publish dates, gaps, downloads → `docs/releases.md` |
| `bun run clean` | strip account-state tools out of an already-captured corpus |
| `bun run doctor` | is the corpus internally consistent |

### diff — compare two captures

```bash
bun run diff 2.1.152 2.1.154                          # one model across two versions
bun run diff 2.1.152 2.1.154 -m claude-sonnet-5
bun run diff 2.1.228 -m claude-opus-5,claude-opus-4-8  # two models at one version
```

Section-anchored body hunks plus a definition-aware tool diff (added/removed/renamed/schema
changed/description reworded). Two guards keep a diff honest: identical shas short-circuit to
"identical", and **different entrypoints hard-refuse** (`--force` to override) — that diff would
measure the entrypoint, not the change.

### report and lineage — transitions and survival

```bash
bun run report  -m claude-opus-5     # per-version transitions: sections added/removed/rewritten, tool changes
bun run lineage -m claude-opus-5     # which content survives across releases, and how often it is reworded
bun run lineage -m claude-opus-5 --trace "defensive security"   # one rule's full wording history
```

`report` answers *what changed at version N*. `lineage` answers *what has persisted, and how edited* —
a different question, and one a diff cannot reach. Content is chained across versions by word-overlap
similarity rather than exact match, because **zero sentences survive this corpus verbatim**: the role
line spans every version but was reworded once ("interactive CLI tool" → "interactive agent"), so exact
matching reports nothing and the durable content hides.

Lineage flags: `--similarity` (default 0.6, the point below which two sentences are different content
rather than one edited sentence), `--gap` (default 2, how many versions a lineage may vanish for and
still count as the same content — the security policy genuinely reverts and returns), `--min-span`,
`--top`.

Caveat when reading the table: environment lines rank near the top by construction. The working
directory appears in every version because isolation pins it, which is an artifact of the harness, not
evidence that Anthropic considers it load-bearing.

### tools — tool-definition evolution

```bash
bun run tools                        # -> docs/tools.md
bun run tools -m claude-sonnet-5     # change the reference model for timeline and lifespans
```

Needs `.tools.json` sidecars (capture with `--keep-tools`). Tracks description rewrites (prompt
engineering) separately from `input_schema` changes (interface changes), detects renames by schema
identity, and renders a tool × model matrix whose **variants** column counts distinct definitions —
models can share every tool *name* while carrying different *definitions*.

### releases — publication metadata

```bash
bun run releases                     # -> docs/releases.md
```

Fetches the npm registry (all versions, publish dates, deprecations — ⚠ rows) and per-version weekly
downloads. Downloads cover the **last 7 days only**; npm keeps no per-version history, so the column is
a snapshot, not a total.

### clean — strip environment tools

```bash
bun run clean -- --dry-run           # report what would be stripped
bun run clean
```

Connector (`cp__*`) and MCP (`mcp__*`) tools are account state, not CLI surface — whether a capture
contains the Microsoft 365 suite depends on what was wired into the capturing account that day. The
proxy filters them at capture time; `clean` applies the same rule to an existing corpus, rewriting
sidecar + frontmatter + manifest together so `tools_sha256` stays verifiable. Idempotent.

### doctor — corpus integrity

```bash
bun run doctor                       # exit 0 = healthy (warnings allowed), exit 1 = errors
bun run doctor path/to/captures
```

Checks the things that have actually gone wrong: sha bindings (`prompt_sha256`, `tools_sha256` verify
against file contents), manifest ↔ disk agreement (clobbered records, missing files, orphans),
connector contamination, sidecar coverage, incomplete version rows, stale `_excluded` evidence, and
entrypoint uniformity. ERROR means the corpus lies somewhere; warn means it is incomplete but honest.
Run it after any concurrent sweeps or manual surgery.

## Development

```bash
bun test           # capture classification, file round-trip, version selection, diff/tool semantics, manifest merging
bun run typecheck
```

The load-bearing logic is `judge()` in `src/capture.ts` — the decision about whether a run is admissible
evidence. Most of its cases cannot be produced on demand against the live API, so they are pinned in
`src/capture.test.ts`.
