#!/usr/bin/env bun
// Validate the external fragment corpus against the wire corpus, and write `docs/fragments.md`.
//
// THE ONE-WAY RULE THIS ENFORCES:
//
//   A static extractor is an oracle for MEMBERSHIP, never for COMPOSITION.
//   "Does this string exist in build X" is answerable from the bundle.
//   "Does this string reach model Y at version X" is answerable only on the wire.
//
// So this script never rewrites a capture from a fragment, and never records a fragment as prompt text.
// It asks three questions, each of which needs both corpora and is unanswerable with either alone:
//
//   1. CONFIRMED — which published strings does the wire show, and to whom? Static extraction has no
//      selector information at all; a fragment file cannot tell you it reaches Sonnet but not Opus 4.8.
//      Every confirmation here carries the model x entrypoint x version set that carries it.
//   2. UNOBSERVED — which published strings appear in no capture? Not a fault of theirs: it names a
//      selector combination our sweep never exercised, which turns the corpus's third state ("unlisted",
//      which says nothing) into a capture plan.
//   3. UNPUBLISHED — which wire lines does no published string account for? Some are session facts that
//      could not be extracted from any bundle (cwd, kernel, dates). The rest are holes in the
//      extraction, and they are reportable upstream.
//
// Matching runs in three tiers, recorded separately because they carry different weight:
//   exact       identical bytes
//   normalized  identical after `normalizeLine` masks paths / model ids / versions / dates / kernel
//   template    a `${...}` fragment line rendered to a wire line, matched by regex on its literal spans
// A template line can never match exactly by construction, so mixing the tiers would report the
// interpolation machinery as a failed prediction.

import { z } from 'zod'
import { settings } from '../src/settings.ts'
import { assertSchema, openDb } from './schema.ts'
import { versionSort } from './ingest.ts'

const DB_PATH = settings.corpusDb
/** A rendered interpolation is unbounded in principle; in practice a runtime value that long is a
 * different line. Bounding it keeps one greedy regex from swallowing a whole paragraph and calling it a
 * match. */
const TEMPLATE_SPAN = 200
/** Below this many letters across a template's literal spans, the line constrains nothing and is treated
 * as making no claim — see `templateMatcher`. */
const MIN_LITERAL_CHARS = 12

const Row = {
  observed: z.object({ version: z.string(), text_sha: z.string(), normalized_sha: z.string() }),
  fragLine: z.object({
    fragment_id: z.number(),
    version: z.string(),
    text: z.string(),
    text_sha: z.string(),
    normalized_sha: z.string(),
    is_template: z.number(),
  }),
  fragment: z.object({
    id: z.number(),
    name: z.string(),
    category: z.string(),
    line_count: z.number(),
    has_logic: z.number(),
  }),
  selector: z.object({
    text_sha: z.string(),
    version: z.string(),
    requested_model: z.string(),
    entrypoint: z.string().nullable(),
  }),
  orphan: z.object({ text: z.string(), version: z.string(), captures: z.number(), section: z.string().nullable() }),
  counts: z.object({ n: z.number() }),
}

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * A `${...}` line as a matcher over rendered wire lines. Splitting on the interpolations and escaping
 * what is left means only the literal spans have to survive rendering — which is exactly the claim the
 * fragment makes.
 *
 * A line whose literal spans carry almost nothing makes almost no claim, and treating it as a matcher is
 * how a validator quietly stops validating. The case that forced this: `${SECURITY_POLICY}.` reduces to
 * the literal `"."`, which matches every sentence in every prompt — it was "explaining" 137 wire lines,
 * including the sdk identity prefix that no published string contains. So spans without letters are
 * dropped, and what remains has to reach MIN_LITERAL_CHARS before the line counts as a claim at all.
 */
export function templateMatcher(text: string): RegExp | null {
  const literals = text.split(/\$\{[^}]*\}/).map(part => part.trim()).filter(part => /[A-Za-z]/.test(part))
  const substance = literals.reduce((total, part) => total + part.length, 0)
  if (literals.length === 0 || substance < MIN_LITERAL_CHARS) return null
  return new RegExp(literals.map(escapeRegex).join(`[\\s\\S]{0,${TEMPLATE_SPAN}}?`))
}

export type Verdict = 'confirmed' | 'partial' | 'unobserved' | 'unjudgeable'

/**
 * A fragment's verdict at one version. `unjudgeable` is a real outcome, not a failure: a fragment whose
 * every line is a bare interpolation makes no claim the wire can check, and calling that "unobserved"
 * would be counting the corpus's own machinery as a miss.
 */
export function verdictOf(params: { matched: number; judgeable: number }): Verdict {
  if (params.judgeable === 0) return 'unjudgeable'
  if (params.matched === 0) return 'unobserved'
  return params.matched === params.judgeable ? 'confirmed' : 'partial'
}

function main(): void {
  const { raw } = openDb(DB_PATH)
  assertSchema(raw)

  const sourceCount = Row.counts.parse(raw.query('SELECT COUNT(*) AS n FROM fragment_sources').get())
  if (sourceCount.n === 0) throw new Error('no fragment sources ingested — run `bun run fragments` first')

  // Versions both corpora hold. Everything below is scoped to these: judging a published version we
  // never captured would report our own sweep gap as their error.
  const versions = z
    .array(z.object({ version: z.string() }))
    .parse(
      raw
        .query(
          `SELECT DISTINCT fs.version AS version FROM fragment_sources fs
           WHERE EXISTS (SELECT 1 FROM captures c WHERE c.version = fs.version AND c.status = 'captured' AND c.surface = 'system')
           ORDER BY fs.version_sort`,
        )
        .all(),
    )
    .map(row => row.version)
  if (versions.length === 0) throw new Error('no version is present in both corpora')

  // Observed text per version, both join keys at once. DISTINCT collapses the ~10 models x 2 entrypoints
  // that carry the same line, which is what makes this table small enough to hold in memory.
  const observedExact = new Map<string, Set<string>>()
  const observedNorm = new Map<string, Set<string>>()
  const observedText = new Map<string, string[]>()
  for (const row of z.array(Row.observed).parse(
    raw
      .query(
        `SELECT DISTINCT c.version AS version, l.text_sha AS text_sha, lt.normalized_sha AS normalized_sha
         FROM lines l
         JOIN captures c ON c.id = l.capture_id
         JOIN line_texts lt ON lt.text_sha = l.text_sha
         WHERE c.status = 'captured' AND c.surface = 'system'`,
      )
      .all(),
  )) {
    if (!observedExact.has(row.version)) {
      observedExact.set(row.version, new Set())
      observedNorm.set(row.version, new Set())
    }
    observedExact.get(row.version)?.add(row.text_sha)
    observedNorm.get(row.version)?.add(row.normalized_sha)
  }
  for (const row of z
    .array(z.object({ version: z.string(), text: z.string() }))
    .parse(
      raw
        .query(
          `SELECT DISTINCT c.version AS version, lt.text AS text
           FROM lines l
           JOIN captures c ON c.id = l.capture_id
           JOIN line_texts lt ON lt.text_sha = l.text_sha
           WHERE c.status = 'captured' AND c.surface = 'system'`,
        )
        .all(),
    )) {
    const bucket = observedText.get(row.version)
    if (bucket === undefined) observedText.set(row.version, [row.text])
    else bucket.push(row.text)
  }

  const fragments = new Map<number, z.infer<typeof Row.fragment>>()
  for (const row of z.array(Row.fragment).parse(
    raw.query('SELECT id, name, category, line_count, has_logic FROM fragments').all(),
  ))
    fragments.set(row.id, row)

  const newest = versions[versions.length - 1] as string

  // Matching runs one version at a time. The obvious form — join every fragment line to every version
  // that ships it and match the lot — expands to ~7M rows (255 versions x ~27k lines each) because a
  // string that survives 60 releases is 60 rows there. Streaming per version keeps the working set at one
  // version's lines and makes the cost linear in the corpus rather than in how long strings live.
  type Tally = { matched: number; judgeable: number }
  type Roll = Record<Verdict, number>
  const emptyRoll = (): Roll => ({ confirmed: 0, partial: 0, unobserved: 0, unjudgeable: 0 })
  const perVersion = new Map<string, Roll>()
  const perCategory = new Map<string, Roll>()
  const templateCache = new Map<string, RegExp | null>()
  // How much of a partial match actually matched. A 500-line API reference sharing one "```" line with a
  // prompt is `partial` on the mechanical definition; without the share it would read like half a hit.
  const partialShares = new Map<string, number[]>()
  const fragLineQuery = raw.query(
    `SELECT fl.fragment_id, fs.version AS version, fl.text, fl.text_sha, fl.normalized_sha, fl.is_template
     FROM fragment_lines fl
     JOIN fragment_versions fv ON fv.fragment_id = fl.fragment_id
     JOIN fragment_sources fs ON fs.id = fv.source_id
     WHERE fs.version = ?`,
  )
  const newestFragLines: z.infer<typeof Row.fragLine>[] = []

  for (const version of versions) {
    const exact = observedExact.get(version)
    const norm = observedNorm.get(version)
    const texts = observedText.get(version) ?? []
    const tallies = new Map<number, Tally>()

    for (const line of z.array(Row.fragLine).parse(fragLineQuery.all(version))) {
      if (version === newest) newestFragLines.push(line)
      const tally = tallies.get(line.fragment_id) ?? { matched: 0, judgeable: 0 }
      if (line.is_template === 1) {
        let matcher = templateCache.get(line.text)
        if (matcher === undefined) {
          matcher = templateMatcher(line.text)
          templateCache.set(line.text, matcher)
        }
        if (matcher !== null) {
          tally.judgeable += 1
          if (texts.some(text => matcher.test(text))) tally.matched += 1
        }
      } else {
        tally.judgeable += 1
        if (exact?.has(line.text_sha) === true || norm?.has(line.normalized_sha) === true) tally.matched += 1
      }
      tallies.set(line.fragment_id, tally)
    }

    for (const [fragmentId, tally] of tallies) {
      const fragment = fragments.get(fragmentId)
      if (fragment === undefined) continue
      const verdict = verdictOf(tally)
      if (verdict === 'partial') {
        const shares = partialShares.get(fragment.category) ?? []
        shares.push(tally.matched / tally.judgeable)
        partialShares.set(fragment.category, shares)
      }
      const versionRoll = perVersion.get(version) ?? emptyRoll()
      versionRoll[verdict] += 1
      perVersion.set(version, versionRoll)
      const categoryRoll = perCategory.get(fragment.category) ?? emptyRoll()
      categoryRoll[verdict] += 1
      perCategory.set(fragment.category, categoryRoll)
    }
  }

  // ---- wire lines no published string accounts for, at the newest shared version
  const orphans = z
    .array(Row.orphan)
    .parse(
      raw
        .query(
          `SELECT lt.text AS text, c.version AS version, COUNT(DISTINCT c.id) AS captures, MIN(l.section) AS section
           FROM lines l
           JOIN captures c ON c.id = l.capture_id
           JOIN line_texts lt ON lt.text_sha = l.text_sha
           WHERE c.status = 'captured' AND c.surface = 'system' AND c.version = ?
             AND NOT EXISTS (
               SELECT 1 FROM fragment_lines fl
               JOIN fragment_versions fv ON fv.fragment_id = fl.fragment_id
               JOIN fragment_sources fs ON fs.id = fv.source_id
               WHERE fs.version = c.version AND (fl.text_sha = lt.text_sha OR fl.normalized_sha = lt.normalized_sha)
             )
           GROUP BY lt.text
           ORDER BY captures DESC, LENGTH(lt.text) DESC`,
        )
        .all(newest),
    )
  // A line counts as unpublished only if no template published AT THIS VERSION could have rendered to it.
  // `templateCache` spans every version ingested, so filtering with all of it would let a string that
  // existed only in 2.0.x explain a 2.1.x wire line — a gap erased by a fragment that was already gone.
  const newestMatchers = newestFragLines
    .filter(line => line.is_template === 1)
    .map(line => templateCache.get(line.text) ?? null)
    .filter((matcher): matcher is RegExp => matcher !== null)
  const orphanTemplateSurvivors = orphans.filter(
    orphan => !newestMatchers.some(matcher => matcher.test(orphan.text)),
  )

  // ---- selector table: which models and entrypoints carry a confirmed string. The wire-only column.
  const selectorRows = z.array(Row.selector).parse(
    raw
      .query(
        `SELECT DISTINCT l.text_sha AS text_sha, c.version AS version, c.requested_model AS requested_model, c.entrypoint AS entrypoint
         FROM lines l JOIN captures c ON c.id = l.capture_id
         WHERE c.status = 'captured' AND c.surface = 'system' AND c.version = ?`,
      )
      .all(newest),
  )
  const selectorsByFragment = new Map<number, { models: Set<string>; entrypoints: Set<string> }>()
  const shaToFragment = new Map<string, number[]>()
  for (const line of newestFragLines.filter(line => line.is_template === 0)) {
    const bucket = shaToFragment.get(line.text_sha) ?? []
    bucket.push(line.fragment_id)
    shaToFragment.set(line.text_sha, bucket)
  }
  for (const row of selectorRows) {
    for (const fragmentId of shaToFragment.get(row.text_sha) ?? []) {
      const entry = selectorsByFragment.get(fragmentId) ?? { models: new Set<string>(), entrypoints: new Set<string>() }
      entry.models.add(row.requested_model)
      if (row.entrypoint !== null) entry.entrypoints.add(row.entrypoint)
      selectorsByFragment.set(fragmentId, entry)
    }
  }

  // ---- report
  const totals = emptyRoll()
  for (const roll of perVersion.values()) for (const key of Object.keys(totals) as Verdict[]) totals[key] += roll[key]
  const judged = totals.confirmed + totals.partial + totals.unobserved + totals.unjudgeable
  const captureCount = Row.counts.parse(
    raw.query("SELECT COUNT(*) AS n FROM captures WHERE status='captured' AND surface='system'").get(),
  )
  const distinctFragments = Row.counts.parse(raw.query('SELECT COUNT(*) AS n FROM fragments').get())

  const pct = (part: number, whole: number) => (whole === 0 ? '—' : `${((100 * part) / whole).toFixed(1)}%`)
  const lines: string[] = []
  lines.push('# Published fragments, validated against the wire')
  lines.push('')
  lines.push('<!-- generated by `bun run validate` — regenerate, do not edit -->')
  lines.push('')
  lines.push(
    'An external project ([Piebald-AI/claude-code-system-prompts](https://github.com/Piebald-AI/claude-code-system-prompts), MIT)',
    'extracts Claude Code\'s prompt strings statically from the compiled bundle, one tag per CLI version. That corpus is an',
    'inventory of what strings *exist*; it carries no evidence about which of them a given version x model x entrypoint',
    'composes. This page joins it to the capture corpus, which carries exactly that and nothing else.',
  )
  lines.push('')
  lines.push('**A published string is a claim. A capture is evidence. The verdicts below are the join.**')
  lines.push('')
  lines.push('| | |')
  lines.push('| --- | --- |')
  lines.push(`| versions in both corpora | ${versions.length} (${versions[0]} → ${newest}) |`)
  lines.push(`| distinct published strings | ${distinctFragments.n.toLocaleString()} |`)
  lines.push(`| system-prompt captures | ${captureCount.n.toLocaleString()} |`)
  lines.push(`| fragment x version judgements | ${judged.toLocaleString()} |`)
  lines.push('')
  lines.push('## Verdicts')
  lines.push('')
  lines.push('`confirmed` every judgeable line observed on the wire · `partial` some · `unobserved` none ·')
  lines.push('`unjudgeable` the string makes no claim the wire can check — pure interpolation, or literal spans too')
  lines.push('thin to constrain anything.')
  lines.push('')
  lines.push('`partial` is a weak signal on long documents: a 500-line API reference that shares one code fence with a')
  lines.push('prompt lands there. The median share says how much of a partial actually matched.')
  lines.push('')
  lines.push('| category | confirmed | partial | median partial share | unobserved | unjudgeable |')
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: |')
  for (const [category, roll] of [...perCategory].sort((a, b) => b[1].confirmed - a[1].confirmed)) {
    const total = roll.confirmed + roll.partial + roll.unobserved + roll.unjudgeable
    const shares = (partialShares.get(category) ?? []).sort((a, b) => a - b)
    const median = shares.length === 0 ? '—' : `${(100 * (shares[Math.floor(shares.length / 2)] ?? 0)).toFixed(0)}%`
    lines.push(
      `| ${category} | ${roll.confirmed.toLocaleString()} (${pct(roll.confirmed, total)}) | ${roll.partial.toLocaleString()} | ${median} | ` +
        `${roll.unobserved.toLocaleString()} | ${roll.unjudgeable.toLocaleString()} |`,
    )
  }
  lines.push('')
  lines.push(
    '`unobserved` is not an upstream error. It names a selector combination our sweep never exercised — a capture plan,',
    'and the only mechanical way this project has to size the corpus\'s third state ("unlisted", which by itself says nothing).',
  )
  lines.push('')
  lines.push(`## Wire text no published string accounts for (${newest})`)
  lines.push('')
  lines.push(
    `${orphanTemplateSurvivors.length} of ${orphans.length} unmatched lines survive template matching. Session facts (cwd, kernel,`,
    'dates) are unextractable from any bundle and belong here; the rest are holes in the extraction.',
  )
  lines.push('')
  lines.push('| captures | section | line |')
  lines.push('| ---: | --- | --- |')
  for (const orphan of orphanTemplateSurvivors.slice(0, 40)) {
    const text = orphan.text.trim().replace(/\|/g, '\\|').slice(0, 150)
    lines.push(`| ${orphan.captures} | ${orphan.section ?? '—'} | ${text} |`)
  }
  lines.push('')
  lines.push(`## Selectors — what static extraction cannot say (${newest})`)
  lines.push('')
  lines.push(
    'For each confirmed string, the models and entrypoints observed carrying it. A fragment file cannot express any of this:',
    'it has no call site, no model, and no entrypoint. Narrowest first — a string reaching one model is a per-model',
    'hotfix, and which model it reaches is a fact only the wire holds.',
  )
  lines.push('')
  lines.push('| string | models | entrypoints |')
  lines.push('| --- | ---: | --- |')
  const selectorTable = [...selectorsByFragment]
    .map(([id, entry]) => ({ fragment: fragments.get(id), entry }))
    .filter(row => row.fragment !== undefined)
    .sort((a, b) => a.entry.models.size - b.entry.models.size)
  for (const row of selectorTable.slice(0, 30)) {
    lines.push(`| ${row.fragment?.name ?? '?'} | ${row.entry.models.size} | ${[...row.entry.entrypoints].sort().join(', ')} |`)
  }
  lines.push('')
  lines.push('## Coverage over time')
  lines.push('')
  lines.push('| version | published | confirmed | partial | unobserved | unjudgeable |')
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: |')
  for (const version of [...versions].sort((a, b) => versionSort(b) - versionSort(a)).slice(0, 30)) {
    const roll = perVersion.get(version) ?? emptyRoll()
    const total = roll.confirmed + roll.partial + roll.unobserved + roll.unjudgeable
    lines.push(
      `| ${version} | ${total} | ${roll.confirmed} | ${roll.partial} | ${roll.unobserved} | ${roll.unjudgeable} |`,
    )
  }
  lines.push('')

  Bun.write(settings.fragmentsDoc, `${lines.join('\n')}\n`)
  process.stderr.write(
    `validate: ${versions.length} shared versions · ${judged.toLocaleString()} judgements · ` +
      `${totals.confirmed.toLocaleString()} confirmed / ${totals.partial.toLocaleString()} partial / ` +
      `${totals.unobserved.toLocaleString()} unobserved / ${totals.unjudgeable.toLocaleString()} unjudgeable\n` +
      `validate: ${orphanTemplateSurvivors.length} unpublished wire lines at ${newest} → ${settings.fragmentsDoc}\n`,
  )
}

if (import.meta.main) main()
