# How the harness composes the system prompt — source findings

Source: `/home/daniel/ACME/claude-code-backup/src` (snapshot ~4 months old, ≈2.1.1xx era).
Everything below is read from code, not inferred from captures. Line references are into that snapshot.
The snapshot predates the `# Delivering work`, `# Corrections`, and Advisor sections (zero grep hits),
which brackets their introduction to after it.

## The pipeline

```
getCLISyspromptPrefix()                 constants/system.ts:30      identity block (3 variants)
getSystemPrompt()                       constants/prompts.ts:444    ordered string[] of named sections
QueryEngine composition                 QueryEngine.ts:321          [custom ?? default, memoryMechanics?, appendSystemPrompt?]
splitSysPromptPrefix()                  utils/api.ts:321            cache-scope assignment, block packing
wire: system = up to 4 array blocks     1 billing header (uncached)
                                        2 identity prefix
                                        3 static sections joined '\n\n'  (cacheScope 'global' on 1P)
                                        4 dynamic sections joined '\n\n' (uncached)
```

Key serialization facts:

- Sections within a block are joined `'\n\n'` (api.ts:355,392,395,432).
- **Blocks are separate `system` array entries; nothing is inserted between them.** The model reads
  them concatenated raw. This is the quill-works "junction defect" (`CLI for Claude.You are Claude
  Code`): a custom `--system-prompt-file` becomes the block after the prefix block, whose text ends
  `…CLI for Claude.` — structural, present for every custom-prompt user.
- A custom system prompt REPLACES the default section list but memory-mechanics and
  `--append-system-prompt` blocks still ride along (QueryEngine.ts:321-324). The wrapper quill-works
  measured is: prefix block + memory mechanics + env enhancement, not the whole default prompt.
- The billing header is itself a system prompt block, filtered by content match
  (`startsWith('x-anthropic-billing-header')`, api.ts:339) — which is why it shows up as line one of
  the captured system field.

## The identity prefix — entrypoint and provider decide it (system.ts:30-46)

| Condition | Prefix |
|---|---|
| interactive | `You are Claude Code, Anthropic's official CLI for Claude.` |
| non-interactive (`-p`) | `You are a Claude agent, built on Anthropic's Claude Agent SDK.` |
| non-interactive + `--append-system-prompt` | `…official CLI for Claude, running within the Claude Agent SDK.` |
| provider = Vertex | forced to the interactive/default prefix regardless |

Consequences: the cli/sdk-cli prompt family split starts at the identity line; there is a THIRD
entrypoint variant we have never captured (`-p` + append); Bedrock/Vertex users receive different
prompts than 1P for the same version.

## Four gating layers modify the composed prompt

1. **Compile-time** — `feature()` from `bun:bundle`, dead-code eliminated per build (prompts.ts:66-98):
   `KAIROS`, `PROACTIVE`, `TOKEN_BUDGET`, `CACHED_MICROCOMPACT`, `NATIVE_CLIENT_ATTESTATION`,
   `EXPERIMENTAL_SKILL_SEARCH`. Different builds physically contain different section code.
2. **Runtime flags** — GrowthBook, `getFeatureValue_CACHED_MAY_BE_STALE` (system.ts:56). Cached
   per machine, possibly stale. THIS is the mechanism behind same-version prompt flip-flops observed
   in the old sweep, and behind flag-gated sections (Advisor class) appearing for some users/days.
3. **Environment** — `CLAUDE_CODE_SIMPLE` collapses the prompt to two lines (prompts.ts:450-454);
   `USER_TYPE=ant` injects employee-only sections (numeric length anchors, prompts.ts:529-537, annotated
   "research shows ~1.2% output token reduction"); `CLAUDE_CODE_ATTRIBUTION_HEADER` falsy kills the
   billing header; `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` → privacy level `essential-traffic`
   (utils/privacyLevel.ts:21), suppressing nonessential network including flag/telemetry traffic.
4. **Session state** — output style can REPLACE the Doing-tasks section (`keepCodingInstructions`,
   prompts.ts:564-567); memory, language, MCP instructions, scratchpad, enabled tools, model.

## Cache economics shape the prompt's structure

- Static/dynamic split around a literal `__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__` marker
  (prompts.ts:114, api.ts:363). Static prefix gets `cacheScope: 'global'` — cached ACROSS
  ORGANIZATIONS on 1P. Dynamic tail is uncached.
- MCP presence flips the whole strategy (`skipGlobalCacheForSystemPrompt`): with MCP tools, no global
  cache scope at all — MCP and non-MCP sessions have differently structured prompts.
- Inline comments record cache-cost tradeoffs driving prompt design, e.g. token_budget section was
  made unconditional because toggling it "bust[ed] ~20K tokens per budget flip" (prompts.ts:540-544).
- INTERPRETATION GUARD for the thematic chart: a section MOVING position across versions is probably
  cache engineering; a section's TEXT changing is intent.

## The section registry is the canonical theme taxonomy

Dynamic sections are registered by name (prompts.ts:491-555): `session_guidance`, `memory`,
`ant_model_override`, `env_info_simple`, `language`, `output_style`, `mcp_instructions`, `scratchpad`,
`frc`, `summarize_tool_results`, `numeric_length_anchors`, `token_budget`, `brief`. Static sections map
to the getSimple*Section functions. Don't invent a heading ontology — grep this registry per version.

## Per-model divergence is manual and deliberate

`@[MODEL LAUNCH]:` checklist comments (prompts.ts:117,120,402,712) mark hand-maintained per-model
content: frontier model name, model family IDs, knowledge cutoffs, and sections scheduled for removal
at a launch ("Remove this section when we launch numbat"). Per-model prompt diffs are authored intent,
which licenses reading them thematically.

## Attestation — a future risk to wire capture

`NATIVE_CLIENT_ATTESTATION` (system.ts:64-91): the billing header carries a `cch=00000` placeholder
that Bun's native HTTP stack overwrites in the serialized body with a hash computed from message chars
+ version; the server verifies the client is genuine. Pass-through proxying survives (bytes unmodified,
placeholder already overwritten before our proxy sees it). If attestation is ever bound to the
connection rather than the body, ANTHROPIC_BASE_URL interception breaks — the day captures start
failing with auth-adjacent errors, check for this first. Header may also carry `cc_workload=`.

## What this explains about our measurements

| Observation (captures) | Mechanism (source) |
|---|---|
| cli vs sdk-cli prompt families | prefix selection on `isNonInteractive` |
| same-version flip-flops in old sweep | GrowthBook flags, cached-may-be-stale |
| Advisor section present pre-isolation, gone after | runtime-flag section; scratch HOME = empty flag cache |
| billing header as first prompt line | header composed as a system block |
| `Shell: unknown` after env allowlist | env-derived line in computeSimpleEnvInfo |
| prompt shrink for new models | per-model manual maintenance + section removals at launch |

## Rework recommendations for the capture tool (proposed, not yet implemented)

1. **Freeze runtime flags**: add `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` to the child env
   allowlist values. Scratch HOME already starts with an empty flag cache; this also stops a mid-run
   flag fetch from mutating composition. Makes the "baseline prompt" measurand exact.
   Cheap; MAY change capture bytes (that's the point).
2. **Preserve block structure**: the wire truth is an array of blocks with cache scopes; we flatten
   with `'\n'` — a byte the model never sees, and it erases the static/dynamic partition and prefix
   identity. Record per-block byte lengths (and cache_control if present) in frontmatter so the
   partition is reconstructible; keep the joined body for diffability. Schema addition; old captures
   remain valid.
3. **Capture tool definitions**: the request body carries every tool description — the second
   instruction channel, same admissibility pipeline applies. At minimum `tools_sha256` + count in
   frontmatter; optionally `--keep-tools` writing the JSON alongside. Without it, instructions moving
   between system prompt and tool descriptions read as deletions in the chart.
4. **Record attestation/workload markers**: note `cch=` presence and `cc_workload=` from the billing
   header in frontmatter — early warning for the attestation risk above.
5. **Interactive (cli) entrypoint mode**: PTY-driven capture; fold entrypoint into `runKey` and the
   output layout BEFORE it exists so the manifest never collides. Also enables the third prefix
   variant (`-p` + `--append-system-prompt`) as a cheap non-PTY addition.
6. **`--simple` control capture** (optional): `CLAUDE_CODE_SIMPLE=1` run as a null-harness control
   condition for quill-works experiments.
