#!/usr/bin/env bun
// Per-tool dossiers -> docs/tools/<name>.md.
//
// Tool descriptions are the majority instruction channel (~8x the prompt at the lean tier) and had no
// per-unit documentation. Each dossier is one tool's biography on the opus-5 sdk spine: birth, death,
// renames, description rewrites (prompt engineering) separated from input_schema changes (interface
// changes), plus the per-model variant matrix at the newest build — where the per-model rollout waves
// and the "which models lack which rules" splits live.

import { readdir, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { loadSidecar, diffRoster, type ToolFingerprint } from './tools.ts'
import { compareVersions } from './versions.ts'

const SDK_TREE = './captures'
const EXCLUDED_SUBDIR = '_excluded'
const SPINE_MODEL = 'claude-opus-5'
const OUTPUT_DIR = new URL('../docs/tools', import.meta.url).pathname
const VERSIONS_JSON = new URL('../corpus/versions.json', import.meta.url).pathname

/** Timeline shows rewrites at or above this; smaller deltas stay in the table. */
const TIMELINE_REWRITE_FLOOR = 200

/**
 * Era boundaries on the sdk spine, for mermaid section coloring (same semantics as every other
 * diagram): claude-code from 1.0.0, sdk-legacy from exactly 1.0.128 [V], harness from exactly
 * 2.1.154 [V]. Curated because they are pinned findings, not per-run derivations.
 */
const ERAS: { family: string; from: string }[] = [
  { family: 'claude-code', from: '1.0.0' },
  { family: 'sdk-legacy', from: '1.0.128' },
  { family: 'harness', from: '2.1.154' },
]

const GLYPH = { born: '⚪', died: '🔴', desc: '🟠', schema: '🟠', rename: '🔷' } as const

type ToolEvent = {
  version: string
  date: string | null
  kind: 'born' | 'died' | 'desc' | 'schema' | 'rename-in' | 'rename-out'
  detail: string
  major: boolean
}

function eraOf(version: string): string {
  let family = ERAS[0]!.family
  for (const era of ERAS) if (compareVersions(version, era.from) >= 0) family = era.family
  return family
}

async function main(): Promise<void> {
  const dates: Record<string, string> = await Bun.file(VERSIONS_JSON)
    .json()
    .catch(() => ({}))
  await mkdir(OUTPUT_DIR, { recursive: true })

  const versions = (await readdir(SDK_TREE, { withFileTypes: true }))
    .filter(entry => entry.isDirectory() && entry.name !== EXCLUDED_SUBDIR)
    .map(entry => entry.name)
    .sort(compareVersions)
  const newestVersion = versions.at(-1)!

  // Walk the spine once, accumulating per-tool event streams.
  const events = new Map<string, ToolEvent[]>()
  const presentAt = new Map<string, string[]>()
  let previous: Map<string, ToolFingerprint> | null = null
  let previousVersion: string | null = null
  for (const version of versions) {
    const tools = await loadSidecar(join(SDK_TREE, version, `${SPINE_MODEL}.tools.json`))
    if (tools === null) continue
    const date = dates[version] ?? null
    for (const name of tools.keys()) {
      const list = presentAt.get(name) ?? []
      list.push(version)
      presentAt.set(name, list)
    }
    if (previous !== null) {
      const diff = diffRoster({ version: previousVersion!, tools: previous }, { version, tools })
      const push = (name: string, event: ToolEvent) => {
        const list = events.get(name) ?? []
        list.push(event)
        events.set(name, list)
      }
      for (const name of diff.added) push(name, { version, date, kind: 'born', detail: 'added to the roster', major: true })
      for (const name of diff.removed) push(name, { version, date, kind: 'died', detail: `removed (last carried at ${previousVersion})`, major: true })
      for (const rename of diff.renamed) {
        push(rename.from, { version, date, kind: 'rename-out', detail: `renamed to ${rename.to}`, major: true })
        push(rename.to, { version, date, kind: 'rename-in', detail: `renamed from ${rename.from}`, major: true })
      }
      for (const name of diff.reschemad) push(name, { version, date, kind: 'schema', detail: 'input_schema changed', major: true })
      for (const name of diff.redescribed) {
        const delta = tools.get(name)!.descriptionBytes - previous.get(name)!.descriptionBytes
        push(name, {
          version,
          date,
          kind: 'desc',
          detail: `description reworded (${delta >= 0 ? '+' : ''}${delta}B)`,
          major: Math.abs(delta) >= TIMELINE_REWRITE_FLOOR,
        })
      }
    }
    previous = tools
    previousVersion = version
  }

  // Newest-build fleet state for the variant matrix.
  const models = (await readdir(join(SDK_TREE, newestVersion)))
    .filter(file => file.endsWith('.tools.json'))
    .map(file => file.replace(/\.tools\.json$/, ''))
    .sort()
  const fleetNewest = new Map<string, Map<string, ToolFingerprint>>()
  const fleetRaw = new Map<string, Map<string, string>>()
  for (const model of models) {
    const tools = await loadSidecar(join(SDK_TREE, newestVersion, `${model}.tools.json`))
    if (tools !== null) fleetNewest.set(model, tools)
    const raw = (await Bun.file(join(SDK_TREE, newestVersion, `${model}.tools.json`)).json()) as {
      name: string
      description?: string
    }[]
    fleetRaw.set(model, new Map(raw.map(tool => [tool.name, tool.description ?? ''])))
  }

  const generatedOn = new Date().toISOString().slice(0, 10)
  const indexRows: { name: string; born: string; last: string; alive: boolean; revisions: number }[] = []

  for (const [name, present] of [...presentAt.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const toolEvents = events.get(name) ?? []
    const born = present[0]!
    const last = present.at(-1)!
    const alive = last === newestVersion
    const descRevisions = toolEvents.filter(event => event.kind === 'desc').length
    const schemaRevisions = toolEvents.filter(event => event.kind === 'schema').length
    indexRows.push({ name, born, last, alive, revisions: descRevisions + schemaRevisions })

    const lines: string[] = [
      `# ${name}`,
      '',
      `Generated ${generatedOn} by \`bun run tool-docs\` — regenerate, don't edit. Spine: \`${SPINE_MODEL}\`, sdk tree.`,
      '',
      '| | |',
      '| --- | --- |',
      `| first seen | ${born} (${dates[born] ?? '—'})${born === versions[0] ? ' — present from the corpus start' : ''} |`,
      `| ${alive ? 'status' : 'last seen'} | ${alive ? `**active** at ${newestVersion}` : `**removed** — last carried at ${last} (${dates[last] ?? '—'})`} |`,
      `| versions present | ${present.length} of ${versions.length} |`,
      `| description rewrites | ${descRevisions} · schema changes: ${schemaRevisions} |`,
      '',
    ]

    // Timeline: major events only, era-sectioned, same conventions as the model dossiers.
    const major = toolEvents.filter(event => event.major)
    if (major.length > 0) {
      lines.push(
        'Era colors: **amber** claude-code · **blue** sdk-legacy · **green** harness. Glyphs: ⚪ born · 🔴 removed · 🟠 rewrite/schema · 🔷 rename.',
        '',
        '```mermaid',
        "%%{init: {'theme':'base','themeVariables':{'cScale0':'#b45309','cScaleLabel0':'#ffffff','cScale1':'#1d4ed8','cScaleLabel1':'#ffffff','cScale2':'#047857','cScaleLabel2':'#ffffff'}}}%%",
        'timeline TD',
        `    title ${name} — major events`,
      )
      let currentEra: string | null = null
      // The first era section must reflect the tool's own birth era, not the corpus start.
      for (const event of major) {
        const era = eraOf(event.version)
        if (era !== currentEra) {
          lines.push(`    section ${era} era`)
          currentEra = era
        }
        const glyph =
          event.kind === 'born' ? GLYPH.born : event.kind === 'died' ? GLYPH.died : event.kind.startsWith('rename') ? GLYPH.rename : GLYPH.desc
        lines.push(`        ${event.version}<br>${event.date ?? ''} : ${glyph} ${event.detail.replace(/[:#]/g, '')}`)
      }
      lines.push('```', '')
    }

    lines.push('## Change log (all events)', '')
    if (toolEvents.length === 0) lines.push('No definition changes across its lifespan.', '')
    else {
      lines.push('| version | date | event |')
      lines.push('| --- | --- | --- |')
      for (const event of toolEvents) lines.push(`| ${event.version} | ${event.date ?? '—'} | ${event.detail} |`)
      lines.push('')
    }

    // Variant matrix at the newest build, alive tools only.
    if (alive) {
      const groups = new Map<string, string[]>()
      for (const model of models) {
        const fingerprint = fleetNewest.get(model)?.get(name)
        if (fingerprint === undefined) continue
        const key = `${fingerprint.descriptionSha}:${fingerprint.schemaSha}`
        const group = groups.get(key) ?? []
        group.push(model)
        groups.set(key, group)
      }
      lines.push(`## Variants at ${newestVersion}`, '')
      if (groups.size <= 1) lines.push(`One definition across all ${models.length} models.`, '')
      else {
        const sorted = [...groups.values()].sort((a, b) => b.length - a.length)
        lines.push(`${groups.size} distinct definitions:`, '')
        for (const group of sorted) lines.push(`- ${group.map(model => `\`${model}\``).join(', ')}`)
        lines.push('')
        // Line-level: what the smaller variants lack relative to the majority definition.
        const majorityModel = sorted[0]![0]!
        const majorityLines = new Set((fleetRaw.get(majorityModel)?.get(name) ?? '').split('\n').filter(line => line.trim().length > 20))
        for (const group of sorted.slice(1)) {
          const variantLines = new Set((fleetRaw.get(group[0]!)?.get(name) ?? '').split('\n').filter(line => line.trim().length > 20))
          const missing = [...majorityLines].filter(line => !variantLines.has(line))
          if (missing.length === 0) continue
          lines.push(`Lines the ${group.map(m => `\`${m}\``).join(', ')} variant lacks vs the majority:`, '')
          for (const line of missing.slice(0, 8)) lines.push(`> ${line.trim().slice(0, 140)}`)
          if (missing.length > 8) lines.push(`> _…and ${missing.length - 8} more_`)
          lines.push('')
        }
      }
    }

    await Bun.write(join(OUTPUT_DIR, `${name}.md`), `${lines.join('\n')}\n`)
  }

  // Index.
  const indexLines = [
    '# Tool dossiers',
    '',
    `One biography per tool ever seen on the \`${SPINE_MODEL}\` sdk spine. Bold = active at ${newestVersion}.`,
    '',
    '| tool | first seen | last seen | definition changes |',
    '| --- | --- | --- | ---: |',
  ]
  for (const row of indexRows.sort((a, b) => Number(b.alive) - Number(a.alive) || a.name.localeCompare(b.name))) {
    const link = `[${row.name}](${row.name}.md)`
    indexLines.push(`| ${row.alive ? `**${link}**` : link} | ${row.born} | ${row.alive ? '—' : row.last} | ${row.revisions} |`)
  }
  await Bun.write(join(OUTPUT_DIR, 'README.md'), `${indexLines.join('\n')}\n`)

  process.stderr.write(`tool-docs: ${indexRows.length} dossiers -> ${OUTPUT_DIR}\n`)
}

if (import.meta.main) await main()
