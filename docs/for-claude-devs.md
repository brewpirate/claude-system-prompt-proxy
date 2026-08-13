# The part of Claude Code you've never seen

Every request Claude Code makes carries an instruction sheet you didn't write and can't read. It's about
9KB of text, plus 72KB of tool descriptions. It changes without notice. It is different for every model
you can pick from the model menu, and those differences are large.

We captured all of it — every published version, 389 releases, byte for byte off the wire. This document
is what we found, and how you can look at your own.

---

## First: how to see it

You don't need to reverse-engineer anything. Claude Code honours `ANTHROPIC_BASE_URL`. Point it at a
local HTTP server, record the `system` field of the request, forward everything to
`https://api.anthropic.com` untouched. No TLS interception, no certificate to install, nothing to patch.
Twenty lines of Node or Bun will do it.

Two things matter for getting a clean read:

**Run it in an empty directory.** The prompt embeds your working directory, your git status, and — in
older versions — a listing of your files. Our first attempt ran inside its own output folder and
recorded prompts 3× larger than reality, because the tool was measuring its own artifacts. If your
capture looks enormous, that's probably why.

**Isolate your home directory.** Set `HOME` to a scratch path with just a copy of your credentials.
Otherwise your global `CLAUDE.md`, your plugins and your feature-flag cache all compose into the capture
and you can't tell what came from Anthropic and what came from you. Doing this dropped our captures by
2.3KB and revealed an entire section that only existed because of local state.

Then verify what you captured actually belongs to the model you asked for. An unavailable model still
gets a fully composed prompt sent for it before the API says no — you'll get a real-looking file that
proves nothing. Check the response echoed back the model you requested.

---

## The single most useful thing we learned

**Your model picker is a rulebook picker.** Not just a capability slider — literally different
instructions, and nobody documents the difference.

Today, at the same version, on the same day:

| | Opus 5 | Fable 5 | Sonnet 5, Haiku, Opus 4.x |
|---|---|---|---|
| Prompt size | 9.5KB | 10.6KB | 27.7KB |
| Told how to communicate with you | **nothing** | a full doctrine | a shorter one |
| "Ask before risky actions" section | one sentence | full paragraph | **full section with examples** |
| Told to stop when it finds something unexpected | **no** | yes | yes |
| Told to use subagents | **banned** | — | encouraged |
| Told to browser-test UI changes | no | no | **yes** |

Those aren't shades of the same document. Opus 5 and the legacy models share under **10%** of their
sentences.

### If you want the careful one, that's a model choice

Sonnet 5 today carries a section Opus 5 doesn't have at all:

> "The cost of pausing to confirm is low, while the cost of an unwanted action (lost work, unintended
> messages sent, deleted branches) can be very high… by default transparently communicate the action and
> ask for confirmation before proceeding."
>
> "If you discover unexpected state like unfamiliar files, branches, or configuration, **investigate
> before deleting or overwriting, as it may represent the user's in-progress work.**… when in doubt, ask
> before acting… **measure twice, cut once.**"

Plus a list of what counts as risky (force-push, `rm -rf`, dropping tables, posting to Slack, amending
published commits), and this, which arrived only recently:

> "If you're unsure whether the user would want something kept, prefer a reversible step (move it aside,
> rename it, or stash it) over deleting."

Opus 5's entire equivalent is: *"Before deleting or overwriting, look at the target."*

The older models are also the only ones told: *"For UI or frontend changes, start the dev server and use
the feature in a browser before reporting the task as complete… **type checking and test suites verify
code correctness, not feature correctness** — if you can't test the UI, say so explicitly rather than
claiming success."*

That's not legacy cruft being left to rot. The reversible-step line is new. They are **actively
maintaining a careful agent** — and shipping it to everything except the flagship.

### The flagship isn't told how to talk to you

Opus 5's prompt contains exactly one sentence about communication: your output renders as markdown in a
terminal. That's it. No guidance on structure, length, leading with the answer, or writing so you can
follow along.

Fable 5 gets a whole doctrine, and it's the best-written text in the corpus:

> "Write it for a teammate who stepped away and is catching up, not for a log file: they don't know the
> codenames or shorthand you created along the way."
>
> "**Being readable and being concise are different things, and readable matters more.** If the user has
> to reread your summary or ask you to explain, any time saved by brevity is gone."
>
> "Lead with the outcome. Your first sentence after finishing should answer 'what happened' — the thing
> the user would ask for if they said 'just give me the TLDR.'"
>
> "Everything the user needs from this turn… must be in the final text message of your turn, with no
> tool calls after it."

Sonnet's version is shorter but has the line I'd put on a poster: *"Brief is good — silent is not."*

If Opus 5 feels different to work with than the others, this is a reasonable place to look. It has the
least instruction about being understandable of any model in the fleet.

---

## Things you control that silently change the prompt

Worth knowing before you debug behaviour that isn't the model's fault:

**A custom output style can delete the coding instructions.** In Anthropic's source, the entire
"Doing tasks" section is conditional: if your output style config sets `keepCodingInstructions` to
false, that section is simply not composed. All the guidance about scope, comments, error handling and
browser-testing vanishes and nothing tells you.

**`--system-prompt-file` replaces everything.** It doesn't layer on top — it substitutes for the whole
default instruction set, including the security clause that Anthropic's safeguards team owns and gates
behind an approval process. If you supply your own prompt, you're also silently removing that. Use
`--append-system-prompt` instead if you just want to add something. (Be aware that in `-p` mode,
appending also changes the identity line the model receives.)

**Print mode and interactive mode get different prompts.** Everything in this document is from `-p`
(headless). Interactive sessions compose a different prompt starting from the identity line down. If
you're comparing behaviour between a script and your terminal, that's a real variable.

**MCP servers change the caching strategy.** With MCP tools connected, the prompt is packaged
differently for cache purposes. Doesn't change the text, does change the cost profile.

**Your `CLAUDE.md` composes into the prompt itself** — Anthropic's own changelog confirms it, describing
a feature that uploads "the system prompt (which includes your CLAUDE.md instructions)". It's not a
separate channel the model can distinguish. It's in there with everything else, and everything else is
about 9KB of Anthropic's instructions restated at full strength every single turn.

---

## Most of the instructions aren't in the system prompt

This surprised us more than anything else. The prompt is 9.5KB. The tool descriptions shipped in the
same request are **72KB** — nearly eight times bigger — and they carry roughly twice as many behavioural
rules.

Real examples, all from tool descriptions, none in the prompt, none in any changelog:

- `Read`: *"Do NOT re-read a file you just edited to verify — Edit/Write would have errored if the
  change failed."*
- `Agent`: *"**Never fabricate or predict a pending agent's results** — the notification is never
  something you write yourself."*
- `Bash`: *"Avoid using this tool to run `cat`, `head`, `tail`, `sed`, `awk`, or `echo` commands."*
- `ExitWorktree`: *"Do NOT call this proactively — only when the user asks."*
- `Workflow`: *"even one that would clearly benefit from parallelism — do NOT call this tool."*

If you're trying to understand why your agent does something, the tool descriptions are where to look
first. They're bigger, they're more specific, and they're changing faster than the prompt.

---

## What fourteen months of changes look like

**It used to ask you things.** The first release had a section called *Proactiveness*: *"Not surprising
the user with actions you take without asking… if the user asks you how to approach something, you
should do your best to answer their question first, and not immediately jump into taking actions."*
Deleted October 2025. A gentler replacement lasted ten weeks. The `AskUserQuestion` tool itself was
removed in June 2026. Today's text says: *"You are operating autonomously. The user is not watching in
real time and cannot answer questions mid-task."*

**The obsession used to be brevity.** Version 1 stacked four separate rules about being short and taught
one-word answers with eight worked examples, including `user: How many golf balls fit inside a jetta? /
assistant: 150000`. Today's Opus 5 prompt says nothing about length at all.

**"You're absolutely right" was explicitly banned.** The old *Professional objectivity* section named the
phrase: *"Avoid using over-the-top validation or excessive praise… such as 'You're absolutely right' or
similar phrases."* That section was deleted in February 2026. The behaviour people complain about was
identified, addressed by name, and then the fix was removed — presumably because it was trained in.

**The tone changed completely.** Version 1 scolded: *"that is unacceptable"*, *"comes across as preachy
and annoying"*, *"the user will feel that you are being too proactive"*. Today's prompt has no emotional
language anywhere.

**Two-day experiments happen to you.** In April 2026 a length-limit instruction appeared for two days
(*"keep text between tool calls to ≤25 words"*), then vanished; it now sits behind an employees-only
flag in the source. In March, every tool disappeared for two days, replaced by a single search tool.
Two MCP tools were added and removed eight times in six weeks.

**But the churn is slowing.** In 2025, about 41% of releases changed the prompt. Since May 2026 it's
15–19%. The unstable period was last year.

---

## Rules that have never worked

Two instructions have been in the prompt continuously for over a year, which means they've never stuck:

> "This directory already exists — write to it directly with the Write tool (**do not run mkdir or check
> for its existence**)." — 57 releases and counting.

> "Only use skills listed in the user-invocable skills section — **don't guess**." — 60 releases.

Whatever's in the prompt right now is, by definition, a problem training hasn't solved. That's a useful
lens: the current instruction list is a live bug report about the model you're using.

---

## What to check in your own setup

If you capture your own prompts, the questions worth asking:

1. **Which family am I on?** Look at the first heading. `# Harness` means the lean prompt (Opus 4.8,
   Opus 5, Fable 5). Anything else means the long one. They behave differently and the difference is not
   subtle.
2. **Does my prompt still have "Executing actions with care"?** If not, your agent hasn't been told to
   pause before destructive operations beyond a single sentence.
3. **How much of it is mine?** Diff your capture against a capture from an empty directory with an
   isolated HOME. The difference is your own configuration — and if it's large, your instructions are
   competing with Anthropic's for the model's attention every turn.
4. **What do my tool descriptions say?** Capture the `tools` array too. It's the bigger half.
5. **Did anything change after an update?** Hash the prompt body. If the hash moves and the changelog
   doesn't mention it, that's the normal case, not an anomaly.

---

## The honest caveats

Everything here is print mode, one account, one machine. Interactive prompts differ. Feature flags mean
another user on the same version can receive different text — we deliberately froze flags to get a
stable baseline, so what we captured is the committed default, not necessarily what you'd see. And
absence of an instruction doesn't prove absence of the behaviour; a lot of what was deleted was deleted
because the model learned it.

But the direction is legible, the dates are exact, and none of it required cooperation from the model.
That's the point: this is the one part of your workflow you were never shown, and it takes about twenty
lines of code to start watching it.
