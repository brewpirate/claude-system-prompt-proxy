#!/usr/bin/env bun
// Named queries over the research database — the interface the corpus is supposed to have.
//
// Each one is a question previously answered by writing a bespoke script and reading its output by hand.
// They double as the acceptance test for the schema: if the database reproduces findings we already
// trust, it is indexing the corpus faithfully.
//
// Every query is built with Kysely so the DB type proves the row shape — no `sql<{…}>` generics, which
// assert a shape rather than checking one. The single exception is FTS5's `MATCH` operator, which has no
// builder equivalent; it appears as one `sql` fragment inside an otherwise typed query.
//
// Usage: bun run corpus/query.ts <name> [arg]
//   stats                    corpus shape
//   clause "<substring>"     which models/entrypoints carry a line containing this text, newest version
//   absent <model>           lines this model's siblings have and it does not  (discovery, no taxonomy)
//   versions "<substring>"   every version a line appears in, as runs, with disappearances marked
//   lifespan "<substring>"   first and last version a matching line appears in
//   search "<phrase>"        FTS5 phrase search over distinct text
//   unpunctuated             prose lines not ending in punctuation  (authorship tell)

import { settings } from '../src/settings.ts'
import { sql } from 'kysely'
import { z } from 'zod'
import { openDb, assertSchema } from './schema.ts'

const NEEDS_ARGUMENT = ['clause', 'versions', 'lifespan', 'search'] as const
const Command = z.enum(['stats', 'clause', 'absent', 'versions', 'lifespan', 'search', 'unpunctuated'])
/**
 * Optional third argument. The corpus holds two instruction channels — the system prompt and the tool
 * descriptions — and a line's channel changes what a result means, so queries that answer "which models
 * carry this" either filter to one surface or label every row with the surface it came from. Silently
 * mixing them is how you conclude a model lacks a rule that lives in its tool descriptions.
 */
const Surface = z.enum(['system', 'tool'])
const Args = z
  .object({ command: Command, argument: z.string().min(1).optional(), surface: Surface.optional() })
  .refine(
    args => !NEEDS_ARGUMENT.includes(args.command as (typeof NEEDS_ARGUMENT)[number]) || args.argument !== undefined,
    { message: 'this command requires a search argument' },
  )

const parsed = Args.safeParse({
  command: process.argv[2],
  argument: process.argv[3],
  surface: process.argv[4],
})
if (!parsed.success) {
  process.stderr.write(
    `${z.prettifyError(parsed.error)}\n\n` +
      `usage: bun run corpus/query.ts <${Command.options.join('|')}> [arg] [${Surface.options.join('|')}]\n`,
  )
  process.exit(1)
}
const args = parsed.data
/** Undefined means "both channels", and every affected query then labels which one each row came from. */
const surface = args.surface

const { db, raw } = openDb(settings.corpusDb)
assertSchema(raw)

async function newestVersionSort(): Promise<number> {
  const row = await db
    .selectFrom('captures')
    .select(({ fn }) => fn.max('version_sort').as('v'))
    .executeTakeFirst()
  return row?.v ?? 0
}

async function stats(): Promise<void> {
  // Separate typed counts rather than a UNION ALL of untyped rows: same result, provable shapes.
  const rows: [string, number][] = [
    ['captures', (await db.selectFrom('captures').select(({ fn }) => fn.countAll<number>().as('n')).executeTakeFirst())?.n ?? 0],
    ['line occurrences', (await db.selectFrom('lines').select(({ fn }) => fn.countAll<number>().as('n')).executeTakeFirst())?.n ?? 0],
    ['distinct lines', (await db.selectFrom('line_texts').select(({ fn }) => fn.countAll<number>().as('n')).executeTakeFirst())?.n ?? 0],
    ['distinct normalized', (await db.selectFrom('line_texts').select(({ fn }) => fn.count<number>('normalized_sha').distinct().as('n')).executeTakeFirst())?.n ?? 0],
    ['versions', (await db.selectFrom('captures').select(({ fn }) => fn.count<number>('version').distinct().as('n')).executeTakeFirst())?.n ?? 0],
    ['models', (await db.selectFrom('captures').select(({ fn }) => fn.count<number>('requested_model').distinct().as('n')).executeTakeFirst())?.n ?? 0],
    ['entrypoints', (await db.selectFrom('captures').select(({ fn }) => fn.count<number>('entrypoint').distinct().as('n')).executeTakeFirst())?.n ?? 0],
    ['profiles', (await db.selectFrom('profiles').select(({ fn }) => fn.countAll<number>().as('n')).executeTakeFirst())?.n ?? 0],
    ['prohibition lines', (await db.selectFrom('line_texts').select(({ fn }) => fn.countAll<number>().as('n')).where('has_prohibition', '=', 1).executeTakeFirst())?.n ?? 0],
  ]
  for (const [label, value] of rows) console.log(`${label.padEnd(22)} ${value}`)
}

/** Which (model, entrypoint) carry a line containing `needle` at the newest captured version. */
async function clause(needle: string): Promise<void> {
  const newest = await newestVersionSort()
  const hits = await db
    .selectFrom('captures as c')
    .innerJoin('lines as l', 'l.capture_id', 'c.id')
    .innerJoin('line_texts as t', 't.text_sha', 'l.text_sha')
    .select(['c.requested_model', 'c.entrypoint', 'c.surface', 'l.section'])
    .distinct()
    .where('c.version_sort', '=', newest)
    .where('c.status', '=', 'captured')
    .where('t.text', 'like', `%${needle}%`)
    .$if(surface !== undefined, qb => qb.where('c.surface', '=', surface!))
    .execute()
  const all = await db
    .selectFrom('captures')
    .select(['requested_model', 'entrypoint'])
    .distinct()
    .where('version_sort', '=', newest)
    .where('status', '=', 'captured')
    .$if(surface !== undefined, qb => qb.where('surface', '=', surface!))
    .orderBy('requested_model')
    .execute()

  // Keyed by model+entrypoint; the value records WHERE the hit was, so a tool-description match is never
  // read as a system-prompt one.
  const have = new Map<string, string>()
  for (const row of hits) {
    const where = row.surface === 'tool' ? `tool:${row.section ?? '?'}` : 'system'
    const key = `${row.requested_model}|${row.entrypoint}`
    have.set(key, have.has(key) && have.get(key) !== where ? `${have.get(key)}, ${where}` : where)
  }
  console.log(`newest captured version — "${needle}"${surface === undefined ? '' : ` (surface: ${surface})`}\n`)
  for (const row of all) {
    const key = `${row.requested_model}|${row.entrypoint}`
    const mark = have.has(key) ? 'YES' : ' — '
    console.log(`  ${mark}  ${row.requested_model.padEnd(18)} (${row.entrypoint})  ${have.get(key) ?? ''}`)
  }
  console.log('\nnote: exact substring. A model may express the same rule in other words — cross-check with `search`.')
}

/**
 * Absence arithmetic: lines this model's siblings carry at the same version and it does not. Pure set
 * difference with no taxonomy, so it surfaces gaps nobody thought to look for — this is the query that
 * reproduces "Opus 5 lacks a whole care section" without being told what to look for.
 */
async function absent(model: string): Promise<void> {
  const newest = await newestVersionSort()
  const rows = await db
    .with('mine', qb =>
      qb
        .selectFrom('captures as c')
        .innerJoin('lines as l', 'l.capture_id', 'c.id')
        .select('l.text_sha')
        .distinct()
        .where('c.requested_model', '=', model)
        .where('c.version_sort', '=', newest)
        .$if(surface !== undefined, qb2 => qb2.where('c.surface', '=', surface!)),
    )
    .with('theirs', qb =>
      qb
        .selectFrom('captures as c')
        .innerJoin('lines as l', 'l.capture_id', 'c.id')
        .select('l.text_sha')
        .select(({ fn }) => fn.count<number>('c.requested_model').distinct().as('siblings'))
        // The surface and section the line came from, so a hole is attributable to a channel. `max` picks
        // arbitrarily for a text carried on both surfaces; measured, exactly 3 texts are (`<example>`,
        // `</example>`, a bare fence) and all three are already below this query's 60-byte floor.
        .select(({ fn }) => fn.max('c.surface').as('surface'))
        .select(({ fn }) => fn.max('l.section').as('section'))
        .where('c.requested_model', '!=', model)
        .where('c.version_sort', '=', newest)
        .$if(surface !== undefined, qb2 => qb2.where('c.surface', '=', surface!))
        .groupBy('l.text_sha'),
    )
    .selectFrom('theirs')
    .innerJoin('line_texts as t', 't.text_sha', 'theirs.text_sha')
    .select(['t.text', 'theirs.siblings', 'theirs.surface', 'theirs.section'])
    .where('theirs.text_sha', 'not in', eb => eb.selectFrom('mine').select('mine.text_sha'))
    .where('t.is_heading', '=', 0)
    .where('t.byte_len', '>', 60)
    .orderBy('theirs.siblings', 'desc')
    .orderBy('t.byte_len', 'desc')
    .limit(25)
    .execute()

  const scope = surface === undefined ? '' : ` on the ${surface} surface`
  console.log(`lines ${model}'s siblings have and it lacks (newest version)${scope}:\n`)
  for (const row of rows) {
    const where = row.surface === 'tool' ? `tool:${row.section ?? '?'}` : 'system'
    console.log(`  [${row.siblings}] ${where.padEnd(16)} ${row.text.slice(0, 120)}`)
  }
}

/**
 * A run's dates and how long it lasted. Duration is the reason to hold publish dates at all: "absent for
 * 2.0.24 → 2.1.19" is 96 versions of nothing in particular, while "absent for 3 months" is the finding.
 * Null when `corpus/versions.json` was missing at ingest, so the column degrades rather than lying.
 */
function dateRange(since: string | null, until: string | null): string {
  if (since === null || until === null) return ''
  const days = Math.round((Date.parse(until) - Date.parse(since)) / 86_400_000)
  const held = days < 1 ? 'same day' : days < 60 ? `${days}d` : `${(days / 30.44).toFixed(1)}m`
  return since === until ? `${since}  (${held})` : `${since} → ${until}  (${held})`
}

/**
 * Every version a matching line appears in, compressed into contiguous runs.
 *
 * `lifespan` gives first and last, which is a span, not a membership — and in this corpus the difference
 * is load-bearing: lines disappear and come back (a one-day security reversion, a rule dropped at a
 * rewrite and restored two releases later). A span hides that; runs show it.
 *
 * Three states are distinguished, because conflating them is how this corpus produces false findings:
 *   present   - captured at that version, and carried
 *   absent    - captured at that version, and not carried  (a real disappearance)
 *   unlisted  - never captured  (says nothing; sampling, not evidence)
 */
async function versions(needle: string): Promise<void> {
  const matches = await db
    .selectFrom('line_texts as t')
    .select(['t.text_sha', 't.text'])
    .select(eb =>
      eb
        .selectFrom('lines as l')
        .innerJoin('captures as c', 'c.id', 'l.capture_id')
        .select(({ fn }) => fn.count<number>('c.version').distinct().as('n'))
        .whereRef('l.text_sha', '=', 't.text_sha')
        .as('version_count'),
    )
    .where('t.text', 'like', `%${needle}%`)
    .orderBy('version_count', 'desc')
    .limit(3)
    .execute()

  if (matches.length === 0) {
    console.log(`no line contains ${JSON.stringify(needle)}`)
    return
  }

  // How many models were captured per version at all — the denominator that turns "3 models carry it"
  // into either partial adoption or a thin sample.
  const captured = await db
    .selectFrom('captures')
    .select(['version', 'version_sort', 'published_at'])
    .select(({ fn }) => fn.count<number>('requested_model').distinct().as('models'))
    .where('status', '=', 'captured')
    .groupBy(['version', 'version_sort', 'published_at'])
    .orderBy('version_sort')
    .execute()

  for (const match of matches) {
    const carriers = new Map(
      (
        await db
          .selectFrom('lines as l')
          .innerJoin('captures as c', 'c.id', 'l.capture_id')
          .select('c.version')
          .select(({ fn }) => fn.count<number>('c.requested_model').distinct().as('n'))
          .where('l.text_sha', '=', match.text_sha)
          .groupBy('c.version')
          .execute()
      ).map(row => [row.version, row.n]),
    )

    // Only the window the line actually occupies: versions outside it are not disappearances.
    const first = captured.findIndex(row => (carriers.get(row.version) ?? 0) > 0)
    const last = captured.findLastIndex(row => (carriers.get(row.version) ?? 0) > 0)
    const window = captured.slice(first, last + 1)

    type Run = { from: string; to: string; since: string | null; until: string | null; carried: number; models: number }
    const runs: Run[] = []
    for (const row of window) {
      const carried = carriers.get(row.version) ?? 0
      const open = runs.at(-1)
      if (open !== undefined && open.carried === carried && open.models === row.models) {
        open.to = row.version
        open.until = row.published_at
      } else {
        runs.push({
          from: row.version,
          to: row.version,
          since: row.published_at,
          until: row.published_at,
          carried,
          models: row.models,
        })
      }
    }

    const span = `${window[0]?.version} → ${window.at(-1)?.version}`
    console.log(`\n${match.version_count} versions · ${span}`)
    console.log(`  ${match.text.slice(0, 120)}\n`)
    for (const run of runs) {
      const range = run.from === run.to ? run.from : `${run.from} – ${run.to}`
      const mark = run.carried === 0 ? '✗' : run.carried === run.models ? ' ' : '~'
      const detail = run.carried === 0 ? `absent (${run.models} models)` : `${run.carried}/${run.models} models`
      console.log(`  ${mark} ${range.padEnd(20)} ${detail.padEnd(24)} ${dateRange(run.since, run.until)}`)
    }
  }

  const total = captured.length
  console.log(
    `\nonly captured versions are listed (${total} of them). A version that does not appear was never` +
      `\nsampled — that is not evidence of absence. ✗ marks a version that was captured and lacked the line.`,
  )
}

/**
 * Mechanical lineage: the version span a matching line occupies. Ordered by `version_sort`, because
 * `MIN(version)` is lexicographic and would report `2.1.100` as earlier than `2.1.9`.
 */
async function lifespan(needle: string): Promise<void> {
  const rows = await db
    .selectFrom('line_texts as t')
    .select('t.text')
    .select(eb => [
      eb
        .selectFrom('lines as l')
        .innerJoin('captures as c', 'c.id', 'l.capture_id')
        .select('c.version')
        .whereRef('l.text_sha', '=', 't.text_sha')
        .orderBy('c.version_sort', 'asc')
        .limit(1)
        .as('first_version'),
      eb
        .selectFrom('lines as l')
        .innerJoin('captures as c', 'c.id', 'l.capture_id')
        .select('c.version')
        .whereRef('l.text_sha', '=', 't.text_sha')
        .orderBy('c.version_sort', 'desc')
        .limit(1)
        .as('last_version'),
      eb
        .selectFrom('lines as l')
        .innerJoin('captures as c', 'c.id', 'l.capture_id')
        .select(({ fn }) => fn.count<number>('c.version').distinct().as('n'))
        .whereRef('l.text_sha', '=', 't.text_sha')
        .as('versions'),
      eb
        .selectFrom('lines as l')
        .innerJoin('captures as c', 'c.id', 'l.capture_id')
        .select(({ fn }) => fn.count<number>('c.requested_model').distinct().as('n'))
        .whereRef('l.text_sha', '=', 't.text_sha')
        .as('models'),
    ])
    .where('t.text', 'like', `%${needle}%`)
    .orderBy('versions', 'desc')
    .limit(20)
    .execute()

  for (const row of rows) {
    console.log(`${String(row.versions).padStart(4)}v ${row.models}m  ${row.first_version} → ${row.last_version}`)
    console.log(`      ${row.text.slice(0, 150)}`)
  }
}

/** FTS5 over distinct text. bm25 is available, but version order is almost always what you want. */
async function search(phrase: string): Promise<void> {
  const rows = await db
    .selectFrom('line_fts as f')
    .innerJoin('line_texts as t', 't.rowid', 'f.rowid')
    .select('t.text')
    .select(eb => [
      eb
        .selectFrom('lines as l')
        .select(({ fn }) => fn.countAll<number>().as('n'))
        .whereRef('l.text_sha', '=', 't.text_sha')
        .as('occurrences'),
      eb
        .selectFrom('lines as l')
        .innerJoin('captures as c', 'c.id', 'l.capture_id')
        .select(({ fn }) => fn.count<number>('c.version').distinct().as('n'))
        .whereRef('l.text_sha', '=', 't.text_sha')
        .as('versions'),
    ])
    // FTS5's MATCH has no builder equivalent; the rest of the query stays typed. The phrase is wrapped in
    // FTS5 double quotes so it is a literal phrase: unquoted, `-` and `:` are operators and a search for
    // "in-progress work" fails as a column reference rather than matching the text a reader can see.
    .where(sql<boolean>`line_fts MATCH ${`"${phrase.replaceAll('"', '""')}"`}`)
    .orderBy('versions', 'desc')
    .limit(20)
    .execute()

  console.log(`${rows.length} distinct lines match ${JSON.stringify(phrase)}\n`)
  for (const row of rows) console.log(`  ${row.versions}v/${row.occurrences}x  ${row.text.slice(0, 140)}`)
}

/** Prose lines that do not end in punctuation — pasted-in hotfixes read differently from authored text. */
async function unpunctuated(): Promise<void> {
  const rows = await db
    .selectFrom('line_texts as t')
    .innerJoin('lines as l', 'l.text_sha', 't.text_sha')
    .innerJoin('captures as c', 'c.id', 'l.capture_id')
    .select('t.text')
    .select(({ fn }) => [
      fn.count<number>('c.version').distinct().as('versions'),
      fn.count<number>('c.requested_model').distinct().as('models'),
    ])
    .where('t.ends_with_period', '=', 0)
    .where('t.is_heading', '=', 0)
    .where('t.is_bullet', '=', 0)
    .where('t.is_code_fence', '=', 0)
    .where('t.byte_len', '>', 40)
    .groupBy('t.text_sha')
    .orderBy('versions', 'desc')
    .limit(20)
    .execute()

  for (const row of rows) console.log(`  ${row.versions}v ${row.models}m  ${row.text.slice(0, 140)}`)
}

const { command, argument } = args
switch (command) {
  case 'stats': await stats(); break
  case 'clause': await clause(argument ?? ''); break
  case 'absent': await absent(argument ?? 'claude-opus-5'); break
  case 'versions': await versions(argument ?? ''); break
  case 'lifespan': await lifespan(argument ?? ''); break
  case 'search': await search(argument ?? ''); break
  case 'unpunctuated': await unpunctuated(); break
}
await db.destroy()
