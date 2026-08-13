# A formula for system prompts, derived from the corpus

## What "successful" can mean here, honestly

The corpus cannot measure efficacy — no A/B results, no behavioural outcomes. It measures **revealed
preference at scale**. Three proxies, in descending strength:

1. **Compression survival** — at (2.1.153, 2.1.157] Anthropic cut the prompt 26KB → 5.4KB (−80%). What
   they kept is their own answer to "if you could keep only a fifth, what would it be?" Strongest single
   artifact in the corpus.
2. **Iteration survival** — text persisting across 94 versions and three family rewrites was repeatedly
   chosen; text deleted was abandoned after live exposure at scale.
3. **Hotfix shape** — per-model patches (the opus-5 ban lines, `Delivering work`, `Corrections`) are
   their most targeted, highest-confidence interventions. The shape they reach for under pressure is
   informative.

Plus one genuine behavioural datapoint from outside the corpus: quill-works measured
`Do not call the AgentTool unless the user requested it` holding across a 12-hour run while
`Ask before continuing` was violated repeatedly in the same run (n=1, but a real measurement).

**Survival is not proof of efficacy**, and Anthropic optimises for autonomous throughput. Where your
objective differs, their deletions may be exactly what you should keep — `Proactiveness` is the case in
point. Use the *structural* laws below; re-decide the *content* against your own goal.

---

## Law 1 — Keep what the model cannot know. Delete what it can be trained to do.

The single strongest pattern in the corpus. The 5.4KB survivor set is almost entirely **environmental
fact the model has no way to infer**:

- how its output is rendered ("displayed to the user as Github-flavored markdown in a terminal")
- what a tool denial means ("a denied call means the user declined it — adjust, don't retry verbatim")
- the provenance of injected content ("`<system-reminder>` tags … are injected by the harness, not the user")
- where memory lives, what the environment is, what the session can invoke

What was deleted was **behaviour**: `Professional objectivity`, `Proactiveness`, `Following conventions`,
`Code style`, `Tone and style`, `No time estimates`, `Asking questions as you work`. Even
"DO NOT ADD ***ANY*** COMMENTS unless asked" — arguably the most famous Claude Code instruction ever —
is gone, surviving as one compressed line ("match its comment density, naming, and idiom").

**Applied:** before writing any line, ask *could the model derive this from the repo, the conversation,
or its training?* If yes, delete it. Your prompt's job is to supply the facts of your environment and
the few preferences that genuinely differ from the default.

## Law 2 — Name an action and its trigger. Never a disposition.

| Survived | Shape |
|---|---|
| "Before deleting or overwriting, look at the target" | trigger → action |
| "a denied call means the user declined it — adjust, don't retry verbatim" | trigger → action → prohibition |
| "Do not call the AgentTool unless the user requested it" | action → exception |
| "if tests fail, say so with the output; if a step was skipped, say that" | enumerated cases |

| Deleted | Shape |
|---|---|
| "Prioritize technical accuracy and truthfulness over validating the user's beliefs" | disposition |
| "You are allowed to be proactive… strive to strike a balance between…" | disposition + balance |
| "You have access to the AskUserQuestion tool to ask when you need clarification, want to validate assumptions, or need to make a decision you're unsure about" | capability note, trigger left to judgement |

Note the third one especially: `Asking questions as you work` failed not because asking is wrong but
because its trigger was *"when you need clarification"* — a judgement call the surrounding frame
overrides. Corroborated independently by quill-works: action+trigger held for 12 hours; disposition
("Ask before continuing") did not.

**Test for every line:** could a reader who believes the opposite still comply? If yes, it's a
disposition — rewrite it as a named action with an observable trigger.

## Law 3 — Order by change frequency, not by importance.

Position in the corpus tracks volatility, not priority:

| Position | Content | Change rate |
|---|---|---|
| top ~2% (before first heading) | identity, safety policy | 3 changes in 94 versions |
| body | environment facts, behavioural rules | moderate |
| dynamic tail | memory, session guidance, env values | per-session |
| absolute end | newest per-model hotfixes (bare, unheaded) | newest wins |

Two forces produce this. [S] Cache economics: everything before the
`__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__` marker is cached across organisations, so anything session-varying
*must* sit after it. And recency: the 2.1.219 ban lines were appended after `Corrections` at the very
end — the highest-attention tail position — rather than filed into a section.

**Applied:** stable frame first, volatile facts last, and put a new corrective at the tail where it will
be read last. Do not reorder for aesthetics — a section moving position in the corpus is usually cache
engineering, not intent.

## Law 4 — One claim per line. No balance instructions.

"Strive to strike a balance between X and Y" died. Every surviving Harness bullet states exactly one
thing. Balance instructions delegate the decision back to the reader, which means the loudest
surrounding frame decides.

## Law 5 — Include a reason only when it classifies unseen cases.

The memory rewrite kept its reasons because they are operative: *"Don't save what the repo already
records… these can be derived by reading the current project state"* tells the reader how to classify a
case the list never mentions. Decorative rationale was compressed away everywhere else. A reason that
only justifies the rule is dead weight; a reason that extends the rule earns its bytes.

## Law 6 — If a lower layer can enforce it, don't write it.

[C] The changelog shows the trade being made explicitly: 2.1.217 capped subagent fan-out at the
capability layer; 2.1.219 moved the restraint into opus-5's prompt and *re-loosened* the caps. They pay
the prompt-layer weakness deliberately, to avoid taxing every model for one model's failure mode.

Enforcement strength, weakest to strongest: prompt prose → hook injection → skill frontmatter
(turn-scoped) → `PreToolUse` hook (blocks) → `--tools` / `--permission-mode` (capability absent).
**Write a rule only for what no lower layer can hold.** A prompt line asking the model not to use a tool
you could simply omit is a rule that will fail on the day nobody is watching.

## Law 7 — Budget realistically: the prompt is a minority of the instruction surface.

Measured at 2.1.228: system prompt 9.5KB, **tool definitions 72KB** — 7.6×. Tool descriptions carry
behavioural instruction too ("even one that would clearly benefit from parallelism — do NOT call this
tool") and you cannot replace them with `--system-prompt-file`. Your prompt sets the frame; the tool
layer argues continuously. Expect ceiling effects and don't try to out-write it.

---

## The template

Derived from the minimal prompt's actual order:

```markdown
<blank first line — the harness prefix is concatenated with no separator>

# Role
<1–2 lines. Do not restate the Claude Code identity; the harness already supplied it.>

# Security and safety
<invariant block — see security-prompt-block.md>

# Environment
<facts the model cannot infer: how output is consumed, what the tools mean here,
 what a denial means, where things live, what this project is>

# Working rules
<the few behavioural rules that genuinely differ from default.
 Each one: named action + observable trigger. No dispositions, no balance clauses.>

# Session
<volatile: current task shape, what's in flight, invocation conventions>

<newest correctives, bare, at the tail>
```

Sizing, from the corpus: 5.4KB is a viable *complete* harness prompt for a frontier model; 27KB is what
the legacy family carries. If your prompt exceeds ~6KB, Law 1 is probably being violated.

## Anti-patterns, each with a corpus receipt

| Anti-pattern | Receipt |
|---|---|
| Opening by restating the assistant's identity | Junction defect — the file is concatenated to `…CLI for Claude.` with no separator; 002 and 003 both produced a malformed run-on sentence in the highest-attention position |
| Dispositions | `Professional objectivity`, `Proactiveness`, `Tone and style` — all deleted |
| Balance instructions | "strive to strike a balance between" — deleted |
| Instructions the model can derive | `Following conventions`, `Code style` — deleted at 2.0 |
| Long rationale | compressed away in the Harness rewrite |
| Rules contradicting the tool layer | 003 hit a live contradiction between the AgentTool ban and plan mode's "launch up to 3 Explore agents IN PARALLEL" |
| Trusting your prompt loaded | 003 ran the default prompt for 1,400 entries without anyone noticing |

## Limits of this framework

- **Survival ≠ efficacy.** These are Anthropic's choices under their objective (autonomous throughput),
  not measured outcomes under yours.
- **One behavioural datapoint** (quill-works, n=1) supports Law 2 directly; the rest is revealed
  preference.
- **sdk-cli baseline, one account, one machine.** Interactive prompts differ from the identity line down.
- **Laws 1–5 are structural and should transfer; the content judgements should not.** Where Anthropic
  deleted something because it hurt autonomy, and you are optimising for steerability, the corpus tells
  you *what* they removed and *when* — which makes their deletions your best candidate list, not your
  prohibition list.
