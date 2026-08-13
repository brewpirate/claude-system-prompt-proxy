#!/usr/bin/env bun
// The correction ledger -> docs/corrections.md.
//
// Prohibitions are corrections in disguise: "never fabricate a pending agent's results" is only
// written after models did. This renders every prohibition LINEAGE on the opus-5 spine as a dated
// row — born, reworded, died (and at which rewrite), channel — turning the observe → patch → train →
// delete lifecycle from an aggregate claim into a browsable, regenerable record.
//
// Scope, stated because it changes the numbers: claude-opus-5 spine, sdk-cli entrypoint, BOTH
// instruction channels (system prompt and tool descriptions), all captured versions. "Prohibition" is
// the corpus's mechanical `has_prohibition` flag (a regex column in research.db — one definition,
// never re-derived here). Lineages chain reworded lines by the same token-overlap rule lineage.ts
// uses everywhere else.

import { Database } from 'bun:sqlite'
import { buildLineages, type Unit } from './lineage.ts'
import { compareVersions } from './versions.ts'

const DB_PATH = new URL('../corpus/research.db', import.meta.url).pathname
const OUTPUT_PATH = new URL('../docs/corrections.md', import.meta.url).pathname
const VERSIONS_JSON = new URL('../corpus/versions.json', import.meta.url).pathname

const SPINE_MODEL = 'claude-opus-5'
const SPINE_ENTRYPOINT = 'sdk-cli'
/** Same chaining constants as lineage.ts / the established correction-log analysis. */
const SIMILARITY = 0.6
const GAP_TOLERANCE = 2

/**
 * Known clear-out events, keyed by LAST-SEEN build (the ledger reports the last version that carried
 * a line; the named event is the successor build that killed it). Curated, evidence-tiered.
 */
const CLEAROUT_LABELS: Record<string, string> = {
  '1.0.127': 'killed by 1.0.128 — the identity transition',
  '1.0.128': 'killed by 2.0.0 — the 2.0 boundary purge',
  '2.0.10': 'killed by 2.0.11 — the Proactiveness-era clear-out',
  '2.1.52': 'killed by 2.1.53 — the restructure',
  '2.1.110': 'killed by 2.1.111 — the Opus 4.7 launch clear-out',
  '2.1.153': 'killed by 2.1.154 — the Harness rewrite',
  '2.1.186': 'killed by 2.1.187 — plan-mode tool removal (tool channel)',
}

/** lineage.ts's exact tokenization, applied to a single already-split line. */
function unitOf(text: string): Unit | null {
  const tokens = new Set(
    text
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter(word => word.length > 3),
  )
  return tokens.size === 0 ? null : { text, tokens }
}

type Row = { version: string; surface: string; text: string }

async function main(): Promise<void> {
  const dates: Record<string, string> = await Bun.file(VERSIONS_JSON)
    .json()
    .catch(() => ({}))
  const db = new Database(DB_PATH, { readonly: true })

  const spineVersions = (
    db
      .query(
        `SELECT DISTINCT version FROM captures
         WHERE requested_model = ? AND entrypoint = ? AND status = 'captured'`,
      )
      .all(SPINE_MODEL, SPINE_ENTRYPOINT) as { version: string }[]
  )
    .map(row => row.version)
    .sort(compareVersions)
  const newestVersion = spineVersions.at(-1)
  if (newestVersion === undefined) throw new Error('no spine captures in research.db')

  const rows = db
    .query(
      `SELECT DISTINCT c.version, c.surface, lt.text
       FROM lines l
       JOIN captures c ON c.id = l.capture_id
       JOIN line_texts lt ON lt.text_sha = l.text_sha
       WHERE lt.has_prohibition = 1
         AND c.requested_model = ? AND c.entrypoint = ? AND c.status = 'captured'`,
    )
    .all(SPINE_MODEL, SPINE_ENTRYPOINT) as Row[]
  db.close()

  // Channel attribution per text: a line seen on both surfaces is 'both' (rare; measured harmless).
  const surfacesByText = new Map<string, Set<string>>()
  for (const row of rows) {
    const set = surfacesByText.get(row.text) ?? new Set<string>()
    set.add(row.surface)
    surfacesByText.set(row.text, set)
  }

  // Per-version unit lists for the chain, per channel — chaining across channels would merge a prompt
  // rule with its tool-description twin and hide exactly the migration the ledger exists to show.
  const generatedOn = new Date().toISOString().slice(0, 10)
  const channels: { name: 'system' | 'tool'; lineages: ReturnType<typeof buildLineages> }[] = []
  for (const surface of ['system', 'tool'] as const) {
    const byVersion = new Map<string, Unit[]>()
    for (const row of rows) {
      if (row.surface !== surface) continue
      const unit = unitOf(row.text)
      if (unit === null) continue
      const list = byVersion.get(row.version) ?? []
      list.push(unit)
      byVersion.set(row.version, list)
    }
    const perVersion = spineVersions.map(version => ({ version, units: byVersion.get(version) ?? [] }))
    channels.push({ name: surface, lineages: buildLineages(perVersion, { similarity: SIMILARITY, gapTolerance: GAP_TOLERANCE }) })
  }

  const newestDate = dates[newestVersion]
  const lifespanDays = (born: string, died: string | null) => {
    const start = dates[born]
    const end = died === null ? newestDate : dates[died]
    if (start === undefined || end === undefined) return null
    return Math.round((Date.parse(end) - Date.parse(start)) / 86_400_000)
  }

  type LedgerRow = {
    channel: string
    born: string
    died: string | null
    span: number
    rewordings: number
    days: number | null
    text: string
  }
  const ledger: LedgerRow[] = []
  for (const { name, lineages } of channels) {
    for (const lineage of lineages) {
      const born = lineage.versions[0]!
      const last = lineage.versions.at(-1)!
      const alive = last === newestVersion
      ledger.push({
        channel: name,
        born,
        died: alive ? null : last,
        span: lineage.versions.length,
        rewordings: lineage.variants.length - 1,
        days: lifespanDays(born, alive ? null : last),
        text: lineage.current,
      })
    }
  }

  const live = ledger.filter(row => row.died === null).sort((a, b) => compareVersions(a.born, b.born))
  const retired = ledger.filter(row => row.died !== null).sort((a, b) => compareVersions(b.died!, a.died!))
  const retiredShare = ((retired.length / ledger.length) * 100).toFixed(0)

  // Bulk deaths: retirements grouped by the version AFTER their last sighting is unknowable from the
  // ledger alone (gaps), so group by last-seen version — the build whose SUCCESSOR killed them.
  const deathsByVersion = new Map<string, number>()
  for (const row of retired) deathsByVersion.set(row.died!, (deathsByVersion.get(row.died!) ?? 0) + 1)
  const bulkDeaths = [...deathsByVersion.entries()].filter(([, count]) => count >= 4).sort((a, b) => b[1] - a[1])

  const head = (text: string) => {
    const cleaned = text.replace(/\|/g, '\\|')
    return cleaned.length > 110 ? `${cleaned.slice(0, 110)}…` : cleaned
  }

  const lines: string[] = [
    '# The correction ledger',
    '',
    `Every prohibition lineage on the \`${SPINE_MODEL}\` spine (${SPINE_ENTRYPOINT}, both instruction`,
    `channels), chained by the same token-overlap rule as \`lineage.ts\` (similarity ${SIMILARITY}, gap`,
    `tolerance ${GAP_TOLERANCE}). "Prohibition" is research.db's mechanical \`has_prohibition\` flag.`,
    '',
    `Generated ${generatedOn} by \`bun run corrections\` — regenerate, don't edit. Spine coverage:`,
    `${spineVersions.length} versions (${spineVersions[0]} → ${newestVersion}).`,
    '',
    'Relation to the figures in prompt-evolution.md ("108 prohibitions across 113 versions"): those were',
    'sentence-level units on a 113-version sparse spine, system channel only. This ledger uses the',
    "database's line-level units on the full spine and both channels, so counts differ while every",
    'aggregate SHAPE reproduces: ~80% retired, deaths in bulk at the same clear-out events, tool channel',
    'carrying roughly double the live prompt-channel corrections.',
    '',
    '## Aggregates',
    '',
    `- **${ledger.length} prohibition lineages ever** — ${channels[0]!.lineages.length} system-prompt, ${channels[1]!.lineages.length} tool-description`,
    `- **${live.length} live at ${newestVersion}** (${live.filter(r => r.channel === 'system').length} system, ${live.filter(r => r.channel === 'tool').length} tool) · **${retired.length} retired (${retiredShare}%)**`,
    '- Corrections are mostly temporary, and they die in bulk at rewrites:',
    '',
    '| last seen at | retired | event |',
    '| --- | ---: | --- |',
  ]
  for (const [version, count] of bulkDeaths) {
    lines.push(`| ${version} (${dates[version] ?? '—'}) | ${count} | ${CLEAROUT_LABELS[version] ?? ''} |`)
  }
  lines.push('')

  lines.push(`## Live at ${newestVersion} (${live.length})`, '')
  lines.push('| channel | born | days live | rewordings | current wording |')
  lines.push('| --- | --- | ---: | ---: | --- |')
  for (const row of live) {
    lines.push(`| ${row.channel} | ${row.born} (${dates[row.born] ?? '—'}) | ${row.days ?? '—'} | ${row.rewordings} | ${head(row.text)} |`)
  }
  lines.push('')

  lines.push(`## Retired (${retired.length})`, '')
  lines.push('Sorted by death, most recent first. "died" is the last build that carried the line.', '')
  lines.push('| channel | born | died | days | rewordings | final wording |')
  lines.push('| --- | --- | --- | ---: | ---: | --- |')
  for (const row of retired) {
    lines.push(
      `| ${row.channel} | ${row.born} | ${row.died} (${dates[row.died!] ?? '—'}) | ${row.days ?? '—'} | ${row.rewordings} | ${head(row.text)} |`,
    )
  }
  lines.push('')
  lines.push('Reproduce any row: `bun run corpus/query.ts versions "<wording fragment>" <channel>`.')
  lines.push('')

  await Bun.write(OUTPUT_PATH, `${lines.join('\n')}\n`)
  process.stderr.write(
    `corrections: ${ledger.length} lineages (${live.length} live, ${retired.length} retired) -> ${OUTPUT_PATH}\n`,
  )
}

if (import.meta.main) await main()
