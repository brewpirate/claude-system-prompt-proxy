# What happened to your coding agent

Claude Code sends a hidden instruction sheet with every request you make. You never see it. It has been
rewritten hundreds of times, and almost none of those rewrites appear in the release notes.

We captured all of it — every published version from the first release to today. 389 versions, 3,890
captures, taken off the wire byte for byte. Nothing here is inferred from asking the model what its
instructions say; it's the actual text that was sent.

If you've felt the tool change under you: it did. Here's when, and what it says now.

*(The technical version with brackets, percentages and methodology is `prompt-evolution.md`. This is the
readable one.)*

---

## It used to ask. Then it stopped. Four times.

The story most people feel but can't point to. It happened in four separate steps over ten months, none
of them announced.

**Step one — 29 September 2025.** The prompt used to say that if the model couldn't work out how to run
your tests, it should *"ask the user for the command to run."* Deleted.

**Step two — 8 October 2025.** A whole section called **Proactiveness** disappeared. It had said:

> "You are allowed to be proactive, but only when the user asks you to do something… **Not surprising
> the user with actions you take without asking**… if the user asks you how to approach something, you
> should do your best to answer their question first, **and not immediately jump into taking actions**."

That is a description of an assistant that works beside you. It was in there from the very first
release. It's been gone since October.

**Step three — 24 February 2026.** They'd tried a gentler replacement in December, a section called
*Asking questions as you work*, which pointed the model at a tool for checking in. It lasted ten weeks.

**Step four — 23 June 2026.** The tool itself. **AskUserQuestion** — the actual mechanism for stopping
mid-task to ask you something — was removed, along with plan mode's enter and exit tools. No changelog
entry.

First the instruction to ask. Then the softer instruction. Then the capability.

Here's the text that stands in their place today:

> "You are operating autonomously. **The user is not watching in real time and cannot answer questions
> mid-task**, so asking 'Want me to…?' or 'Shall I…?' will block the work."

If you use this thing interactively, sitting right there, read that once more. The instruction sheet now
asserts you aren't present.

---

## The nine-day rule

On **9 December 2025** two sentences appeared:

> "Continue working until the task is done or the user stops you."
> "**Do not claim a task is too large, that you lack time, or that context limits prevent completion.**"

That's the most aggressive push-through instruction in the entire corpus — an explicit ban on the model
saying "this is too big." It was removed on **18 December 2025**. Nine days.

Someone shipped it, watched what happened for a week and a half, and took it out. We can't see why. But
we can see that the boldest version of "never stop" didn't survive two weeks.

---

## Look, but don't stop

The single clearest edit in the whole corpus is one deleted half-sentence.

Until this July, every model was told: *"Before deleting or overwriting, look at the target — **if what
you find contradicts how it was described, or you didn't create it, surface that instead of
proceeding.**"*

Look, and if something's off, **stop and say so**.

On **24 July 2026**, the day Opus 5 launched, the second half was cut for that model. Opus 5 now reads:

> "Before deleting or overwriting, look at the target."

Fable 5 and Opus 4.8 still have the full sentence. Opus 5 doesn't.

They kept the checking and removed the stopping. If you want one line that captures the whole direction
of travel, that's it.

---

## Some rules disappeared because they worked

Not everything that vanished is a loss. Plenty of instructions went away because the model actually
learned the behaviour and the words stopped earning their space.

The famous one — **"IMPORTANT: DO NOT ADD \*\*\*ANY\*\*\* COMMENTS unless asked"**, shouted, in triple
asterisks — was dropped on 29 September 2025. Before that they'd tried four escalating versions of the
same rule: shouting, then a list of banned things, then a principle (*"if removing the comment wouldn't
confuse a future reader, don't write it"*), then a hard cap (*"one short line max"*). All of it was
eventually replaced by one calm sentence: *"match its comment density, naming, and idiom."*

Others that quietly stopped being necessary:

- Don't guess URLs — *instructed for 75 straight releases*
- Don't use emoji unless asked — *74 releases*
- Don't add error handling for situations that can't occur
- Don't leave backwards-compatibility cruft lying around
- Don't tick off several finished tasks in one go

Across the whole corpus we found 108 distinct "don't do X" rules. **Eighty-nine are gone.** Most left in
batches during big rewrites — 38 of them on a single day, 28 May 2026.

That's the system working: teach it properly, then stop nagging.

---

## It learned not to trust its own memory

In March 2026 the memory instructions were rewritten, and they didn't just get longer — they **flipped**.

The old version told the model to save architectural decisions, important file paths, project structure,
debugging fixes. The new version forbids those exact things:

> "Don't save code patterns, conventions, architecture, file paths, or project structure — **these can
> be derived by reading the current project state**."

And it added a rule that will feel familiar to anyone who's been given a confident answer about a
function that no longer exists:

> "If the memory names a file path: **check the file exists**. If the memory names a function or flag:
> **grep for it**. If the user is about to act on your recommendation — verify first."

Memory is now officially for things that can't be looked up — who you are, what you've told it, why the
project exists — and explicitly not for anything the code already answers.

---

## It was told to stop apologising

Opus 5 launched with ten brand-new corrections. Four are about the same habit:

> "Avoid unnecessary or excessive self-correction."
> "Don't add apologies or preambles, don't be overly self-critical, and **don't ruminate** or give a
> detailed account of the mistake or **tally past errors**."
> "A follow-up question about your earlier work is not, by itself, a signal that you got something
> wrong."
> "A statement that was accurate needs no correction: **don't re-audit** how you phrased it, how you
> verified it, or limits you already stated."

Four rules against one behaviour, all landing the same day, says the new model had a visible tendency to
spiral — apologising, second-guessing, re-checking work that was already fine. If your agent feels more
self-assured than it did in the spring, that's why, and it's very recent.

Worth noticing the cost: *"don't re-audit how you verified it"* also switches off a useful instinct.
Whether that's a good trade depends on whether you'd rather have confidence or double-checking.

---

## Opus 5 was told to sit on its hands

Right at the bottom of Opus 5's instruction sheet, with no heading, tacked on after everything else:

> "Do not call the AgentTool unless the user requested it"
> "Do not use workflows or deep-research unless the user requested it"

The same day, in the same release, Sonnet 5 is being *encouraged* to delegate — "spawn Agent with
subagent_type=Explore." Same version of the tool, same features available, opposite instructions.

The tool description makes it blunter still: *"even one that would clearly benefit from parallelism — do
NOT call this tool."*

The straightforward reading is that Opus 5 reaches for subagents too eagerly, and rather than take the
feature away from everyone, they told this one model to stop.

---

## The experiments they ran on everybody

With every version captured, you can see things that lasted days.

**The internal test that leaked.** On 16 April 2026 this appeared in the prompt sent to a normal
account: *"Length limits: keep text between tool calls to ≤25 words. Keep final responses to ≤100 words
unless the task requires more detail."* It was gone by 17 April. In Anthropic's own source code, that
same text is now wrapped in a check for `USER_TYPE === 'ant'` — employees only. For two days, an
internal A/B test was running on everyone.

**The two-day tool experiment.** On 4 March 2026 every tool vanished from the request and was replaced
by a single "ToolSearch" tool the model had to query to find the rest. On 6 March they all came back.

**The switch that flapped.** Between April and May 2026, two MCP tools were added and removed **eight
times** in six weeks. Added, pulled, added, pulled — every few days.

**The one-day security U-turn.** Claude Code's security policy loosened in October 2025, from "defensive
security tasks only" to allowing authorised penetration testing and CTF work. On 27 January 2026 it
snapped back to the strict version — and on 28 January it snapped forward again. One day. That clause is
the only part of the prompt with an approval gate in the source code ("DO NOT MODIFY THIS INSTRUCTION
WITHOUT SAFEGUARDS TEAM REVIEW"), which makes a one-day round trip on it unusually interesting.

---

## Things that have never once worked

Reading 389 versions leaves you with favourites.

For **57 releases straight**, the prompt has said: *"This directory already exists — write to it
directly with the Write tool (**do not run mkdir or check for its existence**)."* It's still there. Over
a year of telling models not to create a folder the same sentence just told them exists.

For **60 releases**: *"Only use skills listed in the user-invocable skills section — **don't guess**."*
Still guessing.

And in August 2026 somebody went through the memory section and replaced every em-dash with a colon or a
full stop. They're scrubbing the prompt so it looks less like it was written by an AI.

---

## Two things that are quietly reassuring

**The churn is slowing down.** In 2025, about **41%** of releases changed the prompt. Since May 2026 it's
**15–19%** — and that's true for both prompt families, so it isn't an artefact of one model. The wild
period was last year. Things are settling.

**The cheap model isn't getting a cheaper prompt.** We checked whether Haiku — the fast, inexpensive
option — is given thinner instructions than Opus. It isn't. At the last version where they shared a
prompt, the two documents differ by exactly **two sentences**: the model's own name and its knowledge
cutoff. Everything else is identical, word for word. Whatever you're paying, you get the same rulebook.

---

## What this means if you use it every day

**It's tuned for your absence.** Every deletion in the first section removes something that assumed a
person was there. If you work alongside it — reviewing as it goes, expecting it to check in — you're
using it against its current design. That's a perfectly reasonable way to work. It's just uphill, and
now you know why.

**Most of the instructions aren't in the prompt.** The instruction sheet is about 9KB. The tool
descriptions shipped in the same request are **72KB** — eight times bigger — and they hold twice as many
behavioural rules. Some of the sharpest ones live there, where nobody looks: *"Do NOT re-read a file you
just edited to verify."* *"Never fabricate or predict a pending agent's results."* *"Do NOT call this
proactively — only when the user asks."*

**Different models are different products.** At the same version, Opus 5, Fable 5 and Opus 4.8 share
under two-thirds of their instructions. Switching model doesn't just change how clever the thing is; it
changes what it's been told to do.

**Some of the good rules came from the coding section, and are still there.** Since April 2026: *"For UI
or frontend changes, start the dev server and use the feature in a browser before reporting the task as
complete."* Since October 2025: *"If you notice that you wrote insecure code, immediately fix it."* Since
March 2026: *"Don't retry the identical action blindly, but don't abandon a viable approach after a
single failure either."* It isn't all retreat.

---

## What to watch next

Whatever is in the prompt right now is, by definition, a problem training hasn't solved. Today that list
reads: stick to the scope you were given, stop spiralling into self-correction, stop over-delegating,
don't trust stale memories, don't guess at things you could look up.

When one of those quietly disappears and doesn't return, the behaviour probably got fixed properly.

When one comes back **stronger**, it didn't. That's already happened once: the scope rule was deleted on
25 March 2026 and returned on 24 July — and the new version is broader, now covering doing *too little*
as well as too much. *"The requested scope is the deliverable — don't quietly narrow, widen, or transform
it."* Four attempts at that rule over fourteen months, and it's the only theme in the corpus that's
still getting harder.

Either way, it'll be visible. That's what the corpus is for.
