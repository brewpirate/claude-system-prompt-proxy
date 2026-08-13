# Timeline — model releases and prompt events

Dates are npm publish timestamps (`npm view @anthropic-ai/claude-code time --json`) — authoritative for
when a build reached users. Model releases are from the official `CHANGELOG.md`. Prompt events are from
verified capture (`claude-opus-5` spine, 94 versions, 1.0.0 → 2.1.228); each is a **bracket** — the
change landed after the lower bound and by the upper bound, so the true date sits in that window.

Release cadence over the corpus: **484 published versions in 446 days ≈ 7.6 releases/week.**

## Model releases

| Version | Date | Model | Changelog |
|---|---|---|---|
| 1.0.0 | 2025-05-22 | Sonnet 4, Opus 4 | "Introducing Sonnet 4 and Opus 4 models" |
| 2.0.17 | 2025-10-15 | Haiku 4.5 | "Added Haiku 4.5 to model selector" (2.0.21 adds it for Pro) |
| 2.0.51 | 2025-11-24 | Opus 4.5 | "Added Opus 4.5!" |
| 2.1.32 | 2026-02-05 | Opus 4.6 | "Claude Opus 4.6 is now available!" |
| 2.1.45 | 2026-02-17 | Sonnet 4.6 | "Added support for Claude Sonnet 4.6" |
| 2.1.111 | 2026-04-16 | Opus 4.7 | "Claude Opus 4.7 xhigh is now available!" |
| **2.1.154** | **2026-05-28** | **Opus 4.8** | "Added Claude Opus 4.8 support" + **"The lean system prompt is now the default for all models except Haiku, Sonnet, and Opus 4.7 and earlier"** |
| 2.1.170 | 2026-06-09 | Fable 5 | "Introducing Claude Fable 5: a Mythos-class model" |
| 2.1.197 | 2026-06-30 | Sonnet 5 | "Introducing Claude Sonnet 5: now the default model" |
| **2.1.219** | **2026-07-24** | **Opus 5** | "Added Claude Opus 5 (`claude-opus-5`), now the default Opus model" |

Gaps between launches: 146d → 40 → 73 → 12 → 58 → 42 → 12 → 21 → 24. **Mean 48d, but the last four
average 25d** — launch cadence roughly doubled in 2026.

## Prompt events

| Bracket | Date window | Event |
|---|---|---|
| (1.0.22, 1.0.32] | 2025-06-12 → 06-23 | Security clause first appears (**defensive-only** policy) |
| (1.0.103, 1.0.114] | 2025-09-03 → 09-15 | `Professional objectivity` added (anti-sycophancy) |
| (1.0.125, 1.0.128] | 2025-09-25 → 09-27 | Identity flips: "You are Claude Code" → "You are a Claude agent" |
| (2.0.9, 2.0.13] | 2025-10-06 → 10-09 | **`Proactiveness` deleted** — the answer-before-acting clause |
| (2.0.20, 2.0.24] | 2025-10-16 → 10-20 | Security policy **liberalized** to authorized dual-use |
| (2.0.42, 2.0.43] | 2025-11-14 → 11-17 | `Planning without timelines` added |
| (2.0.43, 2.0.47] | 2025-11-17 → 11-19 | `Looking up your own documentation` added |
| (2.0.68, 2.0.74] | 2025-12-12 → 12-19 | `Asking questions as you work` added |
| (2.0.74, 2.1.0] | 2025-12-19 → 2026-01-07 | `Looking up your own documentation` removed (~30 versions) |
| (2.1.6, 2.1.10] | 2026-01-13 → 01-17 | `No time estimates` replaces `Planning without timelines` |
| (2.1.17, 2.1.21] | 2026-01-22 → 01-28 | Security policy **reverted** to defensive-only |
| (2.1.21, 2.1.28] | 2026-01-28 → 01-31 | Security policy **re-liberalized** (holds to date) |
| (2.1.51, 2.1.55] | 2026-02-23 → 02-25 | **The restructure**: rules-list → operating-manual |
| (2.1.55, 2.1.62] | 2026-02-25 → 02-27 | `auto memory` added |
| (2.1.74, 2.1.78] | 2026-03-11 → 03-17 | `Output efficiency` added |
| (2.1.78, 2.1.85] | 2026-03-17 → 03-26 | **Memory inversion** — what-to-save becomes what-NOT-to-save; 2.2KB → 12.6KB |
| (2.1.85, 2.1.90] | 2026-03-26 → 04-01 | `Session-specific guidance` added |
| (2.1.98, 2.1.105] | 2026-04-09 → 04-13 | `Output efficiency` removed (~27 versions old) |
| (2.1.105, 2.1.112] | 2026-04-13 → 04-16 | `Text output` added |
| (2.1.117, 2.1.122] | 2026-04-21 → 04-28 | `Context management` added |
| (2.1.153, 2.1.157] | 2026-05-27 → 05-29 | **Harness rewrite** — 26KB → 5.4KB, opus-4-8/opus-5/fable-5 only |
| (2.1.206, 2.1.207] | 2026-07-09 → 07-10 | System-authority rewrite (`<system-reminder>` → "modifications to rules") |
| (2.1.207, 2.1.208] | 2026-07-10 → 07-13 | they/them pronoun rule, all three families simultaneously |
| (2.1.218, 2.1.219] | 2026-07-22 → 07-24 | **`Delivering work` + `Corrections`**; opus-5 loses "surface that instead of proceeding" |
| (2.1.226, 2.1.227] | 2026-08-08 → 08-10 | Memory rewritten across families (em-dash purge) |

## Tool releases

From captured `tools` arrays (`--keep-tools` sidecars, 74 of 94 spine versions, 1.0.0 → 2.1.228).
**sdk-cli tool set only** — interactive mode may differ. The 20 versions without sidecars are all in
`.local/legacy/old/` (captured before `--keep-tools` existed) and widen brackets across 2.0.x.
This table is add/remove only; *description* changes are far more frequent and are tracked in
[`prompt-evolution.md`](prompt-evolution.md).

**1.0.0 baseline (15):** Bash, Edit, Glob, Grep, LS, MultiEdit, NotebookEdit, NotebookRead, Read, Task,
TodoRead, TodoWrite, WebFetch, WebSearch, Write

**2.1.228 current (24):** Agent, Bash, CronCreate, CronDelete, CronList, Edit, EnterWorktree,
ExitWorktree, NotebookEdit, Read, ReportFindings, ScheduleWakeup, SendMessage, Skill, TaskCreate,
TaskGet, TaskList, TaskOutput, TaskStop, TaskUpdate, WebFetch, WebSearch, Workflow, Write

| Bracket | Date window | Change |
|---|---|---|
| (1.0.10, 1.0.22] | 2025-06-03 → 06-12 | +`exit_plan_mode` |
| (1.0.42, 1.0.80] | 2025-07-03 → 08-13 | +`BashOutput` `ExitPlanMode` `KillBash` − `NotebookRead` `TodoRead` `exit_plan_mode` (snake_case → PascalCase) |
| (1.0.90, 1.0.103] | 2025-08-24 → 09-03 | − `LS` (folded into Bash/Read) |
| (1.0.103, 1.0.114] | 2025-09-03 → 09-15 | +`KillShell` − `KillBash` (rename) |
| (1.0.114, 1.0.125] | 2025-09-15 → 09-25 | +`SlashCommand` |
| (1.0.125, 2.0.9] | 2025-09-25 → 10-06 | − `MultiEdit` (folded into Edit) |
| (2.0.9, 2.0.20] | 2025-10-06 → 10-16 | **+`Skill`** |
| (2.0.43, 2.0.54] | 2025-11-17 → 11-25 | +`EnterPlanMode` |
| (2.0.54, 2.0.64] | 2025-11-25 → 12-10 | +`AgentOutputTool` |
| (2.0.64, 2.0.68] | 2025-12-10 → 12-12 | +`TaskOutput` − `AgentOutputTool` `BashOutput` |
| (2.0.68, 2.0.74] | 2025-12-12 → 12-19 | **+`AskUserQuestion`** +`LSP` − `SlashCommand` |
| (2.0.74, 2.1.0] | 2025-12-19 → 2026-01-07 | − `LSP` (lifespan ~19 days) |
| (2.1.17, 2.1.21] | 2026-01-22 → 01-28 | +`TaskStop` − `KillShell` |
| (2.1.44, 2.1.51] | 2026-02-16 → 02-23 | +`EnterWorktree` |
| (2.1.55, 2.1.63] | 2026-02-25 → 02-28 | **+`Agent` − `Task`** (rename, at the restructure) |
| (2.1.68, 2.1.74] | 2026-03-04 → 03-11 | +`CronCreate` `CronDelete` `CronList` `ExitWorktree` |
| (2.1.98, 2.1.105] | 2026-04-09 → 04-13 | +`ListMcpResourcesTool` `ReadMcpResourceTool` `ScheduleWakeup` |
| (2.1.105, 2.1.112] | 2026-04-13 → 04-16 | − `ListMcpResourcesTool` `ReadMcpResourceTool` (lifespan ~3 days) |
| (2.1.138, 2.1.142] | 2026-05-09 → 05-14 | **+`TaskCreate` `TaskGet` `TaskList` `TaskUpdate` − `TodoWrite`** (todo list → 4-tool API) |
| (2.1.148, 2.1.160] | 2026-05-22 → 06-01 | **+`Workflow`** |
| (2.1.160, 2.1.165] | 2026-06-01 → 06-05 | **− `Glob` `Grep`** |
| (2.1.183, 2.1.190] | 2026-06-19 → 06-24 | **− `AskUserQuestion` `EnterPlanMode` `ExitPlanMode`** +`SendMessage` |
| (2.1.190, 2.1.200] | 2026-06-24 → 07-03 | +`ReportFindings` |

23 add/remove events in 14.7 months. Notable:

- **`Glob`/`Grep` left the default set** at (2.1.160, 2.1.165], for **all ten models simultaneously**
  (27 → 25 tools; no tool-search replacement appears). Corroborated by changelog 2.1.162: *"`--tools`:
  explicitly listing Grep/Glob now provides the dedicated search tools on native builds with embedded
  search (previously these names were silently ignored)"* — they became **opt-in**, not deleted.
  Cross-channel confirmation: the legacy prompt at 2.1.228 now tells the model to *"use `find` or
  `grep` via the Bash tool directly"*.
- **`AskUserQuestion`, `EnterPlanMode`, `ExitPlanMode` all removed** at (2.1.183, 2.1.190], all models,
  **with no changelog entry**. They had been present in the sdk-cli set for six months, so this is a
  deliberate change rather than headless mode never having offered them. Whether they survive in
  interactive mode is untestable from this corpus. For the steerability thesis this is the tool-channel
  counterpart to `Asking questions as you work` being deleted from the prompt: the section went at
  2026-02-25, the tool went at ~2026-06-24.
- **Renames dominate early churn**: `exit_plan_mode`→`ExitPlanMode`, `KillBash`→`KillShell`,
  `Task`→`Agent`, `AgentOutputTool`→`TaskOutput`, `TodoWrite`→the `Task*` quartet.
- **Consolidation**: `LS`, `MultiEdit`, `NotebookRead`, `TodoRead` all folded into general tools.
- **Shortest-lived tools**: `ListMcpResourcesTool`/`ReadMcpResourceTool` (~3 days), `LSP` (~19 days).
- **Agent infrastructure is the growth area**: `Agent`, `Workflow`, `ScheduleWakeup`, `SendMessage`,
  `ReportFindings`, the `Task*` quartet, `Cron*` trio — all added in 2026.

## Merged chronology

```
2025-05-22  1.0.0     ● Sonnet 4 + Opus 4              ◆ 15 tools at baseline
2025-06-12  1.0.22    ○ security clause (defensive-only)
2025-08-13  1.0.80                                     ◆ snake_case → PascalCase tool names
2025-09-03  1.0.103   ○ Professional objectivity (anti-sycophancy)
2025-09-25  1.0.125   ○ identity flips to "Claude agent"  ── sdk-legacy era begins
2025-10-06  2.0.9     ○ Proactiveness DELETED
2025-10-15  2.0.17    ● Haiku 4.5
2025-10-16  2.0.20    ○ security liberalized (dual-use)  ◆ Skill tool
2025-11-14  2.0.42    ○ Planning without timelines
2025-11-24  2.0.51    ● Opus 4.5
2025-12-12  2.0.68    ○ Asking questions as you work     ◆ AskUserQuestion tool
2026-01-13  2.1.6     ○ No time estimates
2026-01-22  2.1.17    ○ security REVERTED  ─┐ one-week retreat
2026-01-28  2.1.21    ○ security restored  ─┘
2026-02-05  2.1.32    ● Opus 4.6
2026-02-16  2.1.44                                      ◆ EnterWorktree
2026-02-17  2.1.45    ● Sonnet 4.6
2026-02-23  2.1.51    ○ THE RESTRUCTURE                  ◆ Task → Agent (rename)
2026-03-04  2.1.68                                      ◆ Cron* trio, ExitWorktree
2026-03-17  2.1.78    ○ MEMORY INVERSION (prompt doubles)
2026-04-09  2.1.98                                      ◆ ScheduleWakeup
2026-04-13  2.1.105   ○ Text output          ┐
2026-04-16  2.1.111   ● Opus 4.7             ┘ aligned
2026-05-09  2.1.138                                     ◆ TodoWrite → TaskCreate/Get/List/Update
2026-05-22  2.1.148                                     ◆ Workflow
2026-05-27  2.1.153   ○ HARNESS REWRITE      ┐
2026-05-28  2.1.154   ● Opus 4.8 + "lean system prompt is now the default"  ┘ SAME DAY
2026-06-01  2.1.160                                     ◆ Glob + Grep leave default set (opt-in via --tools)
2026-06-09  2.1.170   ● Fable 5
2026-06-19  2.1.183                                     ◆ AskUserQuestion + plan-mode tools REMOVED (silent)
2026-06-24  2.1.190                                     ◆ SendMessage
2026-06-30  2.1.197   ● Sonnet 5  (still on the legacy prompt at 2.1.228)
2026-07-03  2.1.200                                     ◆ ReportFindings
2026-07-10  2.1.207   ○ system-authority rewrite
2026-07-13  2.1.208   ○ pronoun rule, all families
2026-07-22  2.1.218   ○ Delivering work + Corrections  ┐
2026-07-24  2.1.219   ● Opus 5                          ┘ SAME BUILD
2026-08-10  2.1.227   ○ memory rewrite / em-dash purge
2026-08-11  2.1.228                                     ◆ 24 tools

● model release   ○ prompt event   ◆ tool add/remove
(tool dates are the lower bound of their bracket — the change landed by the upper bound)
```

## Alignment

**Three of ~25 prompt events coincide with a model launch — but they are the three largest.**

| Prompt event | Launch | Separation |
|---|---|---|
| `Text output` added | Opus 4.7 (2026-04-16) | within 3 days |
| **Harness rewrite** | **Opus 4.8 (2026-05-28)** | **same day, and changelogged** |
| **`Delivering work` + `Corrections`** | **Opus 5 (2026-07-24)** | **same build** |

Direction matters: **launches reliably bring prompt change; prompt change rarely means a launch.** The
memory inversion, the restructure, `Proactiveness`'s deletion and both security-policy swaps all sit in
launch-free windows — ordinary maintenance, invisible to release notes.

Note Sonnet 5 (2026-06-30) launched **without** the lean prompt and still runs the 27KB legacy prompt at
2.1.228 — the lean rollout is gated per model family, not per release date.

## Launch signature — tested across all seven launches

### Replicated: every launch changes the launching model's prompt

| Launch | Date | Own prompt | Models moved | Tools changed |
|---|---|---|---|---|
| Opus 4.6 (2.1.32) | 2026-02-05 | changed | 10 | 1 |
| Sonnet 4.6 (2.1.45) | 2026-02-17 | changed | **1 — its own only** | 2 |
| Opus 4.7 (2.1.111) | 2026-04-16 | changed | 8 | 5 |
| Opus 4.8 (2.1.154) | 2026-05-28 | changed | 10 | **11** |
| Fable 5 (2.1.170) | 2026-06-09 | changed | 10 | 3 |
| Sonnet 5 (2.1.197) | 2026-06-30 | changed | 10 | 2 |
| Opus 5 (2.1.219) | 2026-07-24 | changed | 10 | 3 |

7/7. Two shapes: **fleet-wide** (8–10 models move together) and **single-model** (Sonnet 4.6 touched
only its own prompt). Tool churn scales with launch significance — the Opus 4.8 + lean-prompt build
moved 11 tools, the largest tool event in the corpus.

### Not replicated: the pre-launch freeze

Raw sample counts suggested a graded pattern (2→2→2→3→4→5→11), but that tracks capture density, not
behaviour. Controlling for how much of each window is actually captured:

| Launch | Freeze window | Captured/published | Verdict |
|---|---|---|---|
| Sonnet 4.6 | 2.1.42 → 2.1.44 | 2/2 | established (2 versions) |
| Opus 4.7 | 2.1.104 → 2.1.105 | 2/2 | established (1 version) |
| **Opus 5** | 2.1.208 → 2.1.218 | **11/11** | **established (11 versions)** |
| Opus 4.6 | 2.1.28 → 2.1.31 | 2/4 | unproven |
| Opus 4.8 | 2.1.142 → 2.1.152 | 3/10 | unproven — 7 unsampled |
| Fable 5 | 2.1.154 → 2.1.165 | 4/10 | unproven — 6 unsampled |
| Sonnet 5 | 2.1.170 → 2.1.190 | 5/16 | unproven — 11 unsampled |

The apparent 20-version Sonnet 5 freeze rests on 5 samples across 16 published versions; any gap could
hold a change-and-revert. Only Opus 5's 11-version freeze is established, and it is n=1 — still the
longest byte-identical run anywhere in the corpus.

Within that one launch the surrounding profile holds: tool churn accelerated 6× (0.10 → 0.62
changes/version) while the prompt was locked, launch day was the only 3-tool day, and corrections
followed at +2 (the fast-mode line finally dropping Opus 4.7, two versions after the changelog did),
+3 and +8.

**Negative result**: no pre-announcement leakage. Every model ID enters the prompt's model list at its
launch version, never earlier. You cannot see a launch coming by reading the prompt.

**To settle the freeze**: capture 2.1.143–2.1.153, 2.1.155–2.1.169, 2.1.171–2.1.196 (24 versions) —
takes it from n=1 to n=4, or kills it.

## Provenance

- Dates: `npm view @anthropic-ai/claude-code time --json`
- Model releases: `CHANGELOG.md` @ v2.1.228
- Prompt events: verified captures in `captures/` + `.local/legacy/old/`, opus-5 spine
- Analysis detail: [`prompt-evolution.md`](prompt-evolution.md) · [`prompt-ownership.md`](prompt-ownership.md)
- Regenerate: `bun run report -m <model>` (transitions) · `bun run lineage -m <model> [--whole|--trace X]`
