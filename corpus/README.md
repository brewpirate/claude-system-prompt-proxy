# corpus — a research database over the captures

The `captures/` and `captures-cli/` trees are the evidence: one markdown file per CLI version × model ×
entrypoint, byte-exact, written by the proxy. This directory builds a queryable **index over** those files.
It is not a replacement for them — if `research.db` is deleted it is rebuilt from the captures in about 25
seconds, and nothing is lost.

The problem it solves is navigation, not scale. 4,759 captures is 444 MB on disk but only **549 distinct
lines of text**; the corpus is enormous in observations and tiny in content. Before this, every question
("which models still carry this rule?", "when did that sentence disappear?") meant writing a new script and
reading its output by hand. Those scripts produced findings that were later retracted, because a script that
answers one question silently answers a slightly different one.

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

## Shape

```
profiles     capture conditions (container, isolation, flag freeze) — the comparability join key
captures     one row per (version × model × entrypoint × profile) observation
lines        one row per line per capture — 589,673 rows, text referenced by hash
line_texts   the 549 distinct texts, stored once, with mechanical form facts
line_fts     FTS5 index over line_texts.text (+ its normalized form)
```

Current corpus:

| | |
|---|---|
| captures | 4,759 |
| line occurrences | 589,673 |
| distinct lines | **549** |
| distinct after masking paths/models/dates | 478 |
| versions | 390 |
| models | 10 |
| entrypoints | 2 (`cli`, `sdk-cli`) |

`lines` is fully enumerated while `line_texts` is deduped. That is a 1,074× redundancy factor: storing text
per occurrence would make one FTS hit return ~1,000 identical rows, and would multiply the cost of any future
embedding pass by the same factor.

## Three design rules

**1. Every column is mechanically derived.** No column encodes an interpretation. `has_prohibition` is a
regex, `ends_with_period` is a character test, `caps_ratio` is arithmetic. This is deliberate: a new
hypothesis must never require re-ingesting or re-labelling the corpus. Semantic labels, if they ever earn
their place, attach to `line_texts.text_sha` — 549 rows that barely grow as the corpus doubles — not to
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
    1.0.98 – 2.0.23       10/10 models
  ✗ 2.0.24 – 2.1.19       absent (10 models captured)
    2.1.20 – 2.1.22       10/10 models
```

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

```bash
rm -f corpus/research.db* && bun run corpus/ingest.ts    # ~25s for 4,759 captures
```

Optional: `corpus/versions.json` (`{"2.1.229": "2026-08-12", ...}`) supplies npm publish dates so temporal
queries work offline. Without it `published_at` is null and version ordering still works.
