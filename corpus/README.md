# corpus — a research database over the captures

The `captures/` and `captures-cli/` trees are the evidence: one markdown file per CLI version × model ×
entrypoint, byte-exact, written by the proxy. This directory builds a queryable **index over** those files.
It is not a replacement for them — if `research.db` is deleted it is rebuilt from the captures in about two
minutes, and nothing is lost.

The problem it solves is navigation, not scale. 4,760 captures across two surfaces are 444 MB on disk but hold
only **2,063 distinct lines of text**; the corpus is enormous in observations and tiny in content. Before
this, every question ("which models still carry this rule?", "when did that sentence disappear?") meant
writing a new script and reading its output by hand. Those scripts produced findings that were later
retracted, because a script that answers one question silently answers a slightly different one.

## Quickstart

```bash
bun run corpus/ingest.ts                             # build (or rebuild) research.db — idempotent
bun run corpus/query.ts stats                        # corpus shape
bun run corpus/query.ts clause "in-progress work"    # which models carry a line, at the newest version
bun run corpus/query.ts absent claude-opus-5         # what this model's siblings have and it lacks
bun run corpus/query.ts versions "Assist with defensive security tasks only"   # every version, as runs
bun run corpus/query.ts lifespan "Professional objectivity"
bun run corpus/query.ts search "reversibility and blast radius"
bun run corpus/query.ts unpunctuated
```

```bash
bun run fragments                                    # index the external published-fragment corpus
bun run validate                                     # judge its claims against the wire → docs/fragments.md
```

## Shape

```
profiles     capture conditions (container, isolation, flag freeze) — the comparability join key
captures     one row per (version × model × entrypoint × surface × profile) observation
lines        one row per line per capture, text referenced by hash
line_texts   the distinct texts, stored once, with mechanical form facts
line_fts     FTS5 index over line_texts.text (+ its normalized form)
```

### Two surfaces

`surface` distinguishes the two instruction channels, and it is not a detail: **tool descriptions are the
larger one** — ~72 KB against ~9 KB of system prompt, 2.37 M of the 2.96 M line rows. Tool text is ingested
line-split with `section` holding the tool name, exactly as prompt lines are sectioned by heading, so
`absent`, `versions`, `clause` and FTS work over it unchanged.

Line-split rather than one blob per tool, deliberately: per-model variants differ by single lines, and blob
granularity collapses that to sha-inequality, which the `.tools.json` sidecar already gives you for free.
Line-split is what makes this a query:

```
$ bun run corpus/query.ts clause "NEVER run destructive git commands" tool
   —   claude-fable-5     (cli)
  YES  claude-haiku-4-5   (cli)  tool:Bash
  YES  claude-opus-4-5    (cli)  tool:Bash
   —   claude-opus-4-8    (cli)
   —   claude-opus-5      (cli)
  YES  claude-sonnet-5    (cli)  tool:Bash
```

Seven legacy models get that guard; the three Harness-family models do not. Their whole `Bash` description
is **14 lines against 99**. The same split the system prompt shows, in the channel that carries eight times
more text.

Queries that answer "which models carry this" take an optional third argument, `system` or `tool`. Omit it
and rows are labelled with the surface they came from — a tool-description match must never be read as a
system-prompt one, which is the mistake that makes a model look like it lacks a rule it has.

`WaitForMcpServers` is excluded at ingest. It appears in 11 of 4,760 sidecars, **ten of them for a single
model** at scattered versions — an MCP startup race against capture order, not a version-gated feature.
Ingested, `absent` and `versions` would report that race as a finding.

Snapshot (the corpus is live and grows; `bun run corpus/query.ts stats` is authoritative):

| | |
|---|---|
| captures | 9,520 (4,760 × 2 surfaces) |
| line occurrences | 2,960,047 |
| — of which tool descriptions | 2,372,629 (80%) |
| distinct lines | **2,063** |
| distinct after masking paths/models/dates | 1,912 |
| versions | 390, all dated |
| models | 10 |
| entrypoints | 2 (`cli`, `sdk-cli`) |

`lines` is fully enumerated while `line_texts` is deduped — a ~1,435× redundancy factor. Storing text per
occurrence would make one FTS hit return a thousand identical rows, and would multiply the cost of any
future embedding pass by the same factor.

**Line granularity also disposes of the normalization problem**, which is a stronger property than it
looks. Every volatile value in a prompt — today's date, the OS/kernel string, the working directory — sits
on its own line. So each confound contaminates exactly *one* `line_text` and leaves every other line's
identity, lifespan and runs confound-free, automatically. At whole-prompt granularity the same problem cost
this project a retraction and a `normalizePrompt()` pass, because one changing date moved the hash of the
entire document. The `normalized_sha` column still exists, but only for questions about the environment
block itself; for everything else the granularity did the work.

## Three design rules

**1. Every column is mechanically derived.** No column encodes an interpretation. `has_prohibition` is a
regex, `ends_with_period` is a character test, `caps_ratio` is arithmetic. This is deliberate: a new
hypothesis must never require re-ingesting or re-labelling the corpus. Semantic labels, if they ever earn
their place, attach to `line_texts.text_sha` — ~550 rows that barely grow as the corpus doubles — not to
captures.

**2. Comparability is a join key, not a hope.** Captures are only comparable under identical conditions, and
measured effects are large: real HOME vs scratch HOME moves 2.3 KB, host vs container changes the kernel
line, an account with connectors adds a whole section. `profiles` records the conditions and every
cross-version query joins on `profile_id`, so two captures taken under different instruments cannot be
silently diffed.

**3. `version_sort`, never `version`.** `MIN(version)` is a text comparison that reports `2.1.100` as earlier
than `2.1.9`. Every ordering uses the integer key. This was a live bug in the first draft of `lifespan`,
which had been printing wrong first/last versions.

## Types: zod is the source of truth

Each table's columns are declared **once**, as a zod schema:

```ts
export const CaptureFields = z.object({
  version: z.string(),
  surface: z.enum(['system', 'tool', 'reminder', 'append', 'claude_md']),
  prompt_sha256: z.string().length(64).nullable(),
  ...
})
export type DB = { captures: CaptureInsert & { id: Generated<number> }, ... }   // z.infer, not restated
```

Kysely's table types come from `z.infer` of those schemas, so the query builder and the runtime validator
cannot disagree. Ingest calls `.parse()` before every insert, which catches what SQLite cannot express —
a sha that is not 64 characters, a `surface` outside the enum, a `caps_ratio` above 1 — with a field name
instead of storing nonsense a later query would treat as evidence.

`assertSchema()` closes the last gap. `CREATE TABLE IF NOT EXISTS` is a no-op against a database written by
an older declaration, so it reads `PRAGMA table_info` and compares the real columns against the same zod
schemas, failing loudly on drift. That is the one failure a typed query builder cannot catch.

Codegen tools (`kysely-codegen` and forks) invert this: they generate types *from* the database. That
direction cannot recover any of the constraints above, because SQLite stores none of them — `surface` comes
back as `z.string()`. The residual cost of this approach, stated plainly: `SCHEMA_SQL` is hand-maintained
alongside the zod schemas, since indexes, `UNIQUE`, foreign keys and FTS5 virtual tables are not expressible
in zod. Two sources with a mechanical consistency check, rather than one source.

Queries are Kysely throughout — including CTEs, correlated subqueries and `NOT IN` — so row shapes are
proven rather than asserted. `sql<{…}>` generics were removed: they are casts wearing a generic. One `sql`
fragment survives, FTS5's `MATCH`, which has no builder equivalent.

The bun:sqlite dialect (~40 lines in `schema.ts`) is written on Kysely's own `SqliteAdapter`,
`SqliteQueryCompiler` and `SqliteIntrospector` rather than taken from `kysely-bun-sqlite`, which is CJS and
`require()`s Kysely — unsupported under Bun 1.3 once Kysely resolves as an async ESM module. It failed or
succeeded depending on module graph order, which is not a property to build on.

## The seven queries, and what they are for

Each is a question that previously took a bespoke script. They double as the acceptance test for the schema:
if the database reproduces findings already established by hand, it is indexing the corpus faithfully.

| query | question | why it is hard to script |
|---|---|---|
| `stats` | corpus shape | — |
| `clause` | which models carry this line, newest version | needs the "and which do not" half |
| `absent` | what a model's siblings have and it lacks | **set difference with no taxonomy** |
| `versions` | **every** version a line appears in, as runs | must separate absence from non-sampling |
| `lifespan` | first and last version a line appears in | needs correct version ordering |
| `search` | FTS5 phrase search over distinct text | needs dedup or it returns 1,000 duplicates |
| `unpunctuated` | prose not ending in punctuation | authorship tell — pasted hotfixes read differently |

`absent` is the important one. It is pure set arithmetic — no categories, no labels, no hypothesis — so it
surfaces gaps nobody thought to look for. It is the query that finds "Opus 5 lacks a whole care section its
seven siblings have" without being told that such a thing might exist. Absence is exactly what diffing
cannot show you, and it is where the findings turned out to be.

### `versions` vs `lifespan`: a span is not a membership

`lifespan` reports first and last. That is fine for a rule that ran continuously and misleading for one
that did not — and in this corpus the second case is common. Lines get dropped at a rewrite and restored
two releases later; one security clause reverted and came back inside a week. `lifespan` renders that as an
unbroken 100-version reign:

```
$ bun run corpus/query.ts versions "Assist with defensive security tasks only"

50 versions · 1.0.98 → 2.1.22
    1.0.98 – 2.0.23      10/10 models        2025-08-29 → 2025-10-20  (52d)
  ✗ 2.0.24 – 2.1.19      absent (10 models)  2025-10-20 → 2026-01-23  (3.1m)
    2.1.20 – 2.1.22      10/10 models        2026-01-27 → 2026-01-28  (1d)
```

That last run is the whole reason to hold publish dates: the clause was restored for **one day** before
going for good. As a version range (`2.1.20 – 2.1.22`) that reads like a normal three-release window.

Three states are kept apart, because conflating them is how this corpus produces false findings:

| | meaning |
|---|---|
| ` ` | captured and carried by every model |
| `~` | captured, carried by some models — a family split, e.g. `2.1.154 – 2.1.231  7/10` |
| `✗` | captured and **not** carried — a real disappearance |
| unlisted | never captured — says nothing at all |

That last row is not pedantry. Roughly four in five published versions are captured (390 at the time of
writing, against a published total that keeps moving), so a run of missing versions is
usually a thin sample rather than a change. A "20-version freeze" reported earlier in this project turned
out to rest on five sampled versions across sixteen published ones, and had to be retracted. `versions`
prints the captured-version count on every run so the denominator is never implicit.

## Known limit: exact match is not the question you meant

`clause` answers "does this model carry a line containing this substring". That is *not* "does this model
have this rule". Demonstrated:

```
$ bun run corpus/query.ts clause "surface that instead of proceeding"
  YES  claude-fable-5     —   claude-opus-5     —   claude-sonnet-5   ...
```

Read carelessly, that says eight models lack the protection. Seven of them have it in other words —
`clause "investigate before deleting or overwriting"` returns YES for all seven, including Sonnet 5. The
substring is absent; the rule is present. Only `claude-opus-5` carries neither phrasing, which is the
actual finding, and it is only visible because both queries were run.

So `clause` prints that caveat on every run, and any finding phrased from it needs a paraphrase cross-check
before it goes in a document. This is the one place a semantic layer (embeddings over the 549 texts, or a
labelling pass) would genuinely earn its keep. Neither is here yet, and the honest reason is that most
questions asked of this corpus so far were exact-match and temporal, not semantic.

## Rebuilding

Ingest is deterministic and idempotent: re-ingesting a capture deletes its lines first, so a re-run after a
schema change reproduces the same rows. Deleting `research.db` and rebuilding is the normal way to apply a
schema change — there are no migrations, because the file corpus is the source and the database is
disposable.

Ingest checkpoints the WAL and then **counts what is on disk**, failing if that disagrees with what it
inserted. This is not defensive decoration: with `synchronous = NORMAL`, closing the handle did not reliably
fold committed WAL frames into the database file, and one run reported 9,520 captures while 400 survived the
process exit. Every count in the summary is now a post-checkpoint read, so the number printed is the number
that persisted.

```bash
rm -f corpus/research.db* && bun run corpus/ingest.ts    # ~2min for 9,520 captures (both surfaces)
```

### Publish dates

`corpus/versions.json` maps version → npm publish date (`{"2.1.231": "2026-08-13", ...}`). It is present
and covers every captured version, which is what lets `versions` report durations rather than only version
ranges — and duration is usually the finding. "Absent 2.0.24 → 2.1.19" is 96 versions of nothing in
particular; "absent 3.1 months, then back for 1 day" is the story.

Regenerate after new releases (npm's registry metadata carries every publish time, including versions that
were unpublished afterwards):

```bash
bun -e 'const m = await fetch("https://registry.npmjs.org/@anthropic-ai/claude-code").then(r => r.json())
  const out = {}
  for (const [v, t] of Object.entries(m.time)) if (v !== "created" && v !== "modified") out[v] = String(t).slice(0, 10)
  await Bun.write("corpus/versions.json", JSON.stringify(out, null, 2) + "\n")'
```

Ingest tolerates its absence — `published_at` goes null, durations disappear, and version ordering still
works off `version_sort`. Dates are validated as `YYYY-MM-DD` at ingest, so a malformed file fails loudly
rather than producing a database where a temporal query silently compares garbage.
