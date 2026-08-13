#!/usr/bin/env bun
// Per-model dossiers -> docs/models/<model>.md, one command.
//
// Every other report slices the corpus by question (transitions, lineages, tools, releases). This one
// slices by MODEL, because that is how people actually ask: "what is opus-5's story?". Each dossier is
// the model's spine timeline (dated via corpus/versions.json), its change-points, its durable content,
// its position relative to the fleet at the newest build, and its entrypoint parity — all mechanical,
// all regenerable.

import { readdir, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { parseCapture, sha256 } from './markdown.ts'
import { sectionsOf, familyOf, normalizePrompt } from './report.ts'
import { unitsOf, buildLineages } from './lineage.ts'
import { loadSidecar } from './tools.ts'
import { compareVersions } from './versions.ts'
import { readManifest } from './manifest.ts'
import type { RunRecord } from './record.ts'

const EXCLUDED_SUBDIR = '_excluded'
const OUTPUT_DIR = new URL('../docs/models', import.meta.url).pathname
const VERSIONS_JSON = new URL('../corpus/versions.json', import.meta.url).pathname
const TOP_LINEAGES = 10

/**
 * One run of consecutive common versions sharing the same cli↔sdk relationship: family pair and
 * section-set divergence. Grouping by this signature compresses ~80 common versions into the handful
 * of eras the comparison actually has.
 */
type ParityRun = {
  first: SpineRow
  last: SpineRow
  signature: string
  familyPair: string
  cliOnly: string[]
  sdkOnly: string[]
  deltas: number[]
}

/**
 * Launch builds, curated: the corpus cannot derive "launch" mechanically (old CLIs compose prompts for
 * models that do not exist yet), so these come from the changelog [C] and the launch-signature analysis
 * in docs/prompt-evolution.md. Models absent here predate the corpus (1.0.0, May 2025).
 */
const LAUNCH_BUILDS: Record<string, { build: string; basis: string }> = {
  'claude-opus-4-6': { build: '2.1.31', basis: 'freeze-window analysis [V]' },
  'claude-sonnet-4-6': { build: '2.1.45', basis: 'single-model launch signature [V]' },
  'claude-opus-4-7': { build: '2.1.111', basis: 'launch clear-out event [V]' },
  'claude-opus-4-8': { build: '2.1.154', basis: 'changelog, same build as Harness rewrite [C]' },
  'claude-fable-5': { build: '2.1.166', basis: 'first post-freeze build [I]' },
  'claude-sonnet-5': { build: '2.1.191', basis: 'first post-freeze build [I]' },
  'claude-opus-5': { build: '2.1.219', basis: 'changelog: "now the default Opus model" [C]' },
}

type SpineRow = {
  version: string
  date: string | null
  bytes: number
  sha: string
  family: string
  sections: Map<string, string>
  promptText: string
}

async function loadDates(): Promise<Record<string, string>> {
  try {
    return await Bun.file(VERSIONS_JSON).json()
  } catch {
    return {}
  }
}

async function loadSpine(outDir: string, model: string, dates: Record<string, string>): Promise<SpineRow[]> {
  const rows: SpineRow[] = []
  for (const entry of await readdir(outDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === EXCLUDED_SUBDIR) continue
    const file = Bun.file(join(outDir, entry.name, `${model}.md`))
    if (!(await file.exists())) continue
    const { record, promptText } = parseCapture(await file.text())
    if (record.status !== 'captured') continue
    const sections = sectionsOf(promptText)
    rows.push({
      version: entry.name,
      date: dates[entry.name] ?? null,
      bytes: record.promptBytes,
      sha: sha256(normalizePrompt(promptText)),
      family: familyOf(promptText, sections),
      sections,
      promptText,
    })
  }
  return rows.sort((a, b) => compareVersions(a.version, b.version))
}

/** Rows where the (normalized) prompt differs from its predecessor — the model's own history. */
function changePoints(spine: SpineRow[]): SpineRow[] {
  return spine.filter((row, index) => index === 0 || row.sha !== spine[index - 1]!.sha)
}

function transitionSummary(previous: SpineRow, current: SpineRow): string {
  const added = [...current.sections.keys()].filter(s => !previous.sections.has(s))
  const removed = [...previous.sections.keys()].filter(s => !current.sections.has(s))
  const changed = [...current.sections.keys()].filter(
    s => previous.sections.has(s) && previous.sections.get(s) !== current.sections.get(s),
  )
  const parts: string[] = []
  if (previous.family !== current.family) parts.push(`family ${previous.family}→${current.family}`)
  if (added.length > 0) parts.push(`+[${added.join(', ')}]`)
  if (removed.length > 0) parts.push(`−[${removed.join(', ')}]`)
  if (changed.length > 0) parts.push(`~[${changed.join(', ')}]`)
  return parts.join(' ') || 'reworded in place'
}

/**
 * Mermaid `timeline` of the model's MAJOR events: family flips, section additions/removals, and
 * ≥1KB rewrites. Pure rewordings stay in the table below the diagram — a 94-period timeline renders
 * as soup. Mermaid parsing rules honored here: colons delimit events (stripped from content), periods
 * group under `section` lines (one per family era), `<br>` breaks period labels.
 */
function mermaidTimeline(model: string, points: SpineRow[]): string[] {
  const clean = (text: string) => text.replace(/[:#]/g, '').trim()
  const named = (verb: string, sections: string[]) => {
    const shown = sections.slice(0, 2).map(clean).join(', ')
    return `${verb} ${shown}${sections.length > 2 ? ` (+${sections.length - 2} more)` : ''}`
  }

  const entries: { row: SpineRow; events: string[] }[] = []
  // Event-type color coding. Mermaid timelines have NO per-event styling (colors bind to sections,
  // and GitHub's strict securityLevel strips inline HTML), so colored glyph prefixes are the one
  // event-level channel that renders everywhere. Glyph color is a separate visual channel from the
  // section-background era colors — glyph = what happened, background = which era.
  const GLYPH = { add: '🟢', remove: '🔴', rewrite: '🟠', era: '🔷', birth: '⚪' } as const
  for (const [index, row] of points.entries()) {
    if (index === 0) {
      entries.push({ row, events: [`${GLYPH.birth} first capture, ${(row.bytes / 1024).toFixed(1)}KB`] })
      continue
    }
    const previous = points[index - 1]!
    const added = [...row.sections.keys()].filter(s => !previous.sections.has(s))
    const removed = [...previous.sections.keys()].filter(s => !row.sections.has(s))
    const delta = row.bytes - previous.bytes
    const events: string[] = []
    if (row.family !== previous.family) events.push(`${GLYPH.era} ${row.family} family begins`)
    if (added.length > 0) events.push(`${GLYPH.add} ${named('adds', added)}`)
    if (removed.length > 0) events.push(`${GLYPH.remove} ${named('removes', removed)}`)
    if (events.length === 0 && Math.abs(delta) >= 1000) {
      events.push(`${GLYPH.rewrite} ${(delta / 1024).toFixed(1)}KB rewrite in place`)
    }
    if (events.length > 0) entries.push({ row, events })
  }

  // Color = family era, IDENTICAL across every dossier so color reads as family at a glance:
  //   amber #b45309  claude-code era   (the original product identity)
  //   blue  #1d4ed8  sdk-legacy era    (the SDK fork, 1.0.128+)
  //   green #047857  harness era       (the lean rewrite, 2.1.154+)
  // cScale indices are positional per diagram, but every model's spine starts at 1.0.0 and walks the
  // same era sequence, so position == family in all dossiers. If a future spine ever starts mid-era,
  // revisit this mapping.
  const THEME =
    "%%{init: {'theme':'base','themeVariables':{" +
    "'cScale0':'#b45309','cScaleLabel0':'#ffffff'," +
    "'cScale1':'#1d4ed8','cScaleLabel1':'#ffffff'," +
    "'cScale2':'#047857','cScaleLabel2':'#ffffff'}}}%%"
  const lines = [
    'Era colors (background): **amber** claude-code · **blue** sdk-legacy · **green** harness. ' +
      'Event glyphs: 🟢 section added · 🔴 section removed · 🟠 rewrite in place · 🔷 family flip · ⚪ first capture.',
    '',
    '```mermaid',
    THEME,
    'timeline TD',
    `    title ${clean(model)} — family eras and structural events`,
  ]
  let currentFamily: string | null = null
  for (const { row, events } of entries) {
    if (row.family !== currentFamily) {
      lines.push(`    section ${clean(row.family)} era`)
      currentFamily = row.family
    }
    lines.push(`        ${row.version}<br>${row.date ?? ''} : ${events.map(clean).join(' : ')}`)
  }
  lines.push('```')
  return lines
}

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  const outDir = args.find(arg => !arg.startsWith('-')) ?? './captures'
  const cliDir = './captures-cli'
  const dates = await loadDates()
  await mkdir(OUTPUT_DIR, { recursive: true })

  // Discover models from the newest version directory.
  const versionDirs = (await readdir(outDir, { withFileTypes: true }))
    .filter(entry => entry.isDirectory() && entry.name !== EXCLUDED_SUBDIR)
    .map(entry => entry.name)
    .sort(compareVersions)
  const newestVersion = versionDirs.at(-1)
  if (newestVersion === undefined) throw new Error(`no captures under ${outDir}`)
  const models = (await readdir(join(outDir, newestVersion)))
    .filter(file => file.endsWith('.md'))
    .map(file => file.replace(/\.md$/, ''))
    .sort()

  // Fleet state at the newest build, for the uniqueness sections.
  const fleet = new Map<string, SpineRow>()
  const fleetTools = new Map<string, Map<string, { descriptionSha: string; schemaSha: string }>>()
  for (const model of models) {
    const { record, promptText } = parseCapture(await Bun.file(join(outDir, newestVersion, `${model}.md`)).text())
    const sections = sectionsOf(promptText)
    fleet.set(model, {
      version: newestVersion,
      date: dates[newestVersion] ?? null,
      bytes: record.promptBytes,
      sha: sha256(normalizePrompt(promptText)),
      family: familyOf(promptText, sections),
      sections,
      promptText,
    })
    const sidecar = await loadSidecar(join(outDir, newestVersion, `${model}.tools.json`))
    if (sidecar !== null) fleetTools.set(model, sidecar)
  }

  // The cli tree's excluded runs are honest holes worth printing (a remap exclusion documents what
  // that CLI version substituted for the requested model). Absence of the manifest = no cli data.
  let cliExclusions = new Map<string, RunRecord[]>()
  try {
    for (const run of (await readManifest(cliDir)).values()) {
      if (run.status !== 'excluded') continue
      const list = cliExclusions.get(run.requestedModel) ?? []
      list.push(run)
      cliExclusions.set(run.requestedModel, list)
    }
  } catch {
    cliExclusions = new Map()
  }

  const generatedOn = new Date().toISOString().slice(0, 10)

  for (const model of models) {
    const spine = await loadSpine(outDir, model, dates)
    if (spine.length === 0) continue
    const points = changePoints(spine)
    const newest = spine.at(-1)!
    const launch = LAUNCH_BUILDS[model]

    // Lineages over change-point versions only: identical adjacent prompts add spans but no
    // information, and the quadratic chain over the full spine is ~20x slower for the same table.
    const lineages = buildLineages(
      points.map(row => ({ version: row.version, units: unitsOf(row.promptText) })),
      { similarity: 0.6, gapTolerance: 2 },
    )

    const lines: string[] = [
      `# ${model}`,
      '',
      `Generated ${generatedOn} by \`bun run models\` — regenerate, don't edit. Spine: sdk-cli tree.`,
      '',
      '| | |',
      '| --- | --- |',
      `| captured versions | ${spine.length} (${spine[0]!.version} → ${newest.version}) |`,
      `| launch | ${launch ? `${launch.build} (${dates[launch.build] ?? 'date unknown'}) — ${launch.basis}` : 'predates the corpus (already present at 1.0.0)'} |`,
      `| current prompt | ${newest.bytes}B, ${newest.sections.size} sections, family \`${newest.family}\` |`,
      `| prompt changes | ${points.length - 1} across ${spine.length - 1} captured transitions (${(((points.length - 1) / Math.max(1, spine.length - 1)) * 100).toFixed(0)}%) |`,
    ]
    lines.push('')

    // Entrypoint comparison, built from every version present in BOTH trees.
    const cliSpine = await loadSpine(cliDir, model, dates)
    const sdkByVersion = new Map(spine.map(row => [row.version, row]))
    const common = cliSpine.filter(row => sdkByVersion.has(row.version))
    if (common.length > 0) {
      const runs: ParityRun[] = []
      for (const cliRow of common) {
        const sdkRow = sdkByVersion.get(cliRow.version)!
        const cliOnly = [...cliRow.sections.keys()].filter(s => !sdkRow.sections.has(s))
        const sdkOnly = [...sdkRow.sections.keys()].filter(s => !cliRow.sections.has(s))
        const familyPair = `${cliRow.family} / ${sdkRow.family}`
        const signature = `${familyPair}|${cliOnly.join(',')}|${sdkOnly.join(',')}`
        const previous = runs.at(-1)
        if (previous !== undefined && previous.signature === signature) {
          previous.last = cliRow
          previous.deltas.push(cliRow.bytes - sdkRow.bytes)
        } else {
          runs.push({
            first: cliRow,
            last: cliRow,
            signature,
            familyPair,
            cliOnly,
            sdkOnly,
            deltas: [cliRow.bytes - sdkRow.bytes],
          })
        }
      }

      lines.push('## Entrypoint comparison — interactive (cli) vs headless (sdk-cli)', '')
      lines.push(
        `${common.length} versions captured in both trees (${common[0]!.version} → ${common.at(-1)!.version}), grouped into runs by family pair and section divergence:`,
        '',
      )
      lines.push('| versions | dates | family cli / sdk | cli-only sections | sdk-only sections | Δ bytes (cli−sdk) |')
      lines.push('| --- | --- | --- | --- | --- | --- |')
      for (const run of runs) {
        const range = run.first.version === run.last.version ? run.first.version : `${run.first.version} – ${run.last.version}`
        const dateRange = run.first.date === run.last.date ? (run.first.date ?? '—') : `${run.first.date ?? '—'} → ${run.last.date ?? '—'}`
        const min = Math.min(...run.deltas)
        const max = Math.max(...run.deltas)
        const delta = min === max ? `${min >= 0 ? '+' : ''}${min}` : `${min >= 0 ? '+' : ''}${min} … ${max >= 0 ? '+' : ''}${max}`
        const sections = (list: string[]) => (list.length > 0 ? list.map(s => `\`${s}\``).join(', ') : '—')
        lines.push(`| ${range} | ${dateRange} | ${run.familyPair} | ${sections(run.cliOnly)} | ${sections(run.sdkOnly)} | ${delta} |`)
      }
      lines.push('')

      // Verdict at the newest common version — the standing parity check.
      const lastRun = runs.at(-1)!
      const settledDelta = lastRun.deltas.at(-1)!
      const doctrinal = lastRun.cliOnly.length === 0 && lastRun.sdkOnly.length === 0
      lines.push(
        doctrinal
          ? `**Parity verdict at ${lastRun.last.version}: no doctrinal divergence.** Section sets identical; Δ ${settledDelta >= 0 ? '+' : ''}${settledDelta}B is the known surface delta (identity line, \`!\`-prefix tip, shell fact).`
          : `**Parity verdict at ${lastRun.last.version}: entrypoints diverge.** cli-only: ${lastRun.cliOnly.join(', ') || 'none'}; sdk-only: ${lastRun.sdkOnly.join(', ') || 'none'} — read the diff before drawing conclusions.`,
        '',
      )

      const holes = cliExclusions.get(model) ?? []
      if (holes.length > 0) {
        const rendered = holes
          .sort((a, b) => compareVersions(a.cliVersion, b.cliVersion))
          .map(run => `${run.cliVersion} (${run.exclusionReason}${run.exclusionReason === 'model-remapped' && run.modelId !== null ? ` → ${run.modelId}` : ''})`)
          .join(', ')
        lines.push(`Interactive holes — honest exclusions, not gaps: ${rendered}.`, '')
      }
    }


    lines.push('## Prompt timeline', '')
    lines.push(...mermaidTimeline(model, points))
    lines.push('', 'Full change-point table (the diagram shows structural events only; rewordings appear below):', '')
    lines.push('| version | date | bytes | Δ | what changed |')
    lines.push('| --- | --- | ---: | ---: | --- |')
    for (const [index, row] of points.entries()) {
      const previous = index === 0 ? null : points[index - 1]!
      const delta = previous === null ? '' : `${row.bytes - previous.bytes >= 0 ? '+' : ''}${row.bytes - previous.bytes}`
      const what = previous === null ? '(first capture)' : transitionSummary(previous, row)
      lines.push(`| ${row.version} | ${row.date ?? '—'} | ${row.bytes} | ${delta} | ${what} |`)
    }
    lines.push('')

    // Durable content: lineages chained across change-points, longest-lived first. Span counts
    // CHANGE-POINTS survived (each one an edit event the content outlived), not calendar versions.
    const durable = [...lineages]
      .filter(lineage => lineage.versions.length >= 2)
      .sort((left, right) => right.versions.length - left.versions.length || left.current.localeCompare(right.current))
      .slice(0, TOP_LINEAGES)
    lines.push('## Durable content (top lineages across change-points)', '')
    lines.push('| survived | rewordings | first | last | current wording (head) |')
    lines.push('| ---: | ---: | --- | --- | --- |')
    for (const lineage of durable) {
      const head = lineage.current.length > 90 ? `${lineage.current.slice(0, 90)}…` : lineage.current
      lines.push(
        `| ${lineage.versions.length}/${points.length} | ${lineage.variants.length - 1} | ${lineage.versions[0]} | ${lineage.versions.at(-1)} | ${head.replace(/\|/g, '\\|')} |`,
      )
    }
    lines.push('')

    // Fleet position at the newest build.
    const siblings = models.filter(other => other !== model)
    const mySections = newest.sections
    const uniqueHas = [...mySections.keys()].filter(section =>
      siblings.every(other => !fleet.get(other)!.sections.has(section)),
    )
    const uniqueLacks = [
      ...new Set(siblings.flatMap(other => [...fleet.get(other)!.sections.keys()])),
    ].filter(section => !mySections.has(section) && siblings.every(other => fleet.get(other)!.sections.has(section)))
    lines.push(`## Fleet position at ${newestVersion}`, '')
    lines.push(`- family: \`${newest.family}\` (${models.filter(m => fleet.get(m)!.family === newest.family).length} of ${models.length} models)`)
    lines.push(`- sections ONLY this model has: ${uniqueHas.length > 0 ? uniqueHas.map(s => `\`${s}\``).join(', ') : 'none'}`)
    lines.push(`- sections EVERY sibling has and this model lacks: ${uniqueLacks.length > 0 ? uniqueLacks.map(s => `\`${s}\``).join(', ') : 'none'}`)

    const myTools = fleetTools.get(model)
    if (myTools !== undefined) {
      const variantTools: string[] = []
      for (const [tool, fingerprint] of myTools) {
        const siblingPrints = siblings
          .map(other => fleetTools.get(other)?.get(tool))
          .filter(entry => entry !== undefined)
        if (siblingPrints.length === 0) continue
        const mine = `${fingerprint.descriptionSha}:${fingerprint.schemaSha}`
        const matching = siblingPrints.filter(entry => `${entry!.descriptionSha}:${entry!.schemaSha}` === mine).length
        if (matching === 0) variantTools.push(tool)
      }
      lines.push(
        `- tools: ${myTools.size}; model-specific definitions (no sibling matches): ${variantTools.length > 0 ? variantTools.map(t => `\`${t}\``).join(', ') : 'none'}`,
      )
    }
    lines.push('')

    await Bun.write(join(OUTPUT_DIR, `${model}.md`), `${lines.join('\n')}\n`)
    process.stderr.write(`models: ${model} — ${spine.length} versions, ${points.length - 1} change-points\n`)
  }

  process.stderr.write(`models: wrote ${models.length} dossiers to ${OUTPUT_DIR}\n`)
}

if (import.meta.main) await main()
