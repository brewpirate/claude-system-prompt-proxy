#!/usr/bin/env bun
// Lineage tracking: which prompt content survives across releases, and how much it is edited on the way.
//
// WHY NOT A DIFF: a diff answers "did this version change". It cannot answer "this instruction has been
// present for 80 releases and been reworded twice", which is the question that separates load-bearing
// content from churn. Measured on this corpus, ZERO sentences survive every version verbatim — so exact
// matching reports nothing and the durable content hides. Lineages are therefore chained by similarity,
// which makes "survived with minimal edits" a measurable property instead of an all-or-nothing test.
//
// A lineage is one piece of content followed through time: first version, last version, how many
// releases it spans, and how many distinct wordings it went through.

import { settings } from './settings.ts'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { parseCapture } from './markdown.ts'
import { compareVersions } from './versions.ts'

const EXCLUDED_SUBDIR = '_excluded'

/** Below this, two sentences are different content rather than one edited sentence. */
const DEFAULT_SIMILARITY = 0.6
/**
 * A lineage may vanish for this many sampled versions and still be treated as the same content when it
 * returns. The corpus contains real flip-flops (the security policy reverted for one release, then came
 * back); without tolerance each side of a revert becomes its own short lineage and the durability of the
 * clause is understated.
 */
const DEFAULT_GAP_TOLERANCE = 2
/** Shorter fragments are list scaffolding and headings, not instructions. */
const MIN_SENTENCE_LENGTH = 45

export type Unit = {
  text: string
  /** Content words used for the similarity prefilter and score. */
  tokens: Set<string>
}

export type Lineage = {
  /** Every version in which this content appeared, oldest first. */
  versions: string[]
  /** Distinct wordings observed, each tagged with the version it first appeared in. */
  variants: { version: string; text: string }[]
  /** Most recent wording. */
  current: string
  /** Index into the version list where this lineage was last seen — used for gap tolerance. */
  lastSeenIndex: number
}

/** Split a prompt into instruction-sized units. */
export function unitsOf(promptText: string): Unit[] {
  const units: Unit[] = []
  const seen = new Set<string>()
  for (const raw of promptText.split(/(?<=[.!?])\s+|\n/)) {
    // Strip list markers only. A leading backtick belongs to a code span (`<system-reminder>`) and
    // removing it corrupts the recorded text.
    const text = raw.trim().replace(/^[-*\s]+/, '').trim()
    if (text.length < MIN_SENTENCE_LENGTH) continue
    if (seen.has(text)) continue
    seen.add(text)
    const tokens = new Set(
      text
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .split(/\s+/)
        .filter(word => word.length > 3),
    )
    if (tokens.size === 0) continue
    units.push({ text, tokens })
  }
  return units
}

/**
 * Jaccard overlap of content words. Chosen over an edit-distance ratio because this runs
 * units × lineages × versions times; a quadratic string metric makes a full-corpus run take minutes,
 * and word overlap separates "same sentence, reworded" from "different sentence" just as well.
 */
export function similarity(left: Set<string>, right: Set<string>): number {
  let shared = 0
  for (const token of left) if (right.has(token)) shared += 1
  const union = left.size + right.size - shared
  return union === 0 ? 0 : shared / union
}

export function buildLineages(
  perVersion: { version: string; units: Unit[] }[],
  options: { similarity: number; gapTolerance: number },
): Lineage[] {
  const lineages: Lineage[] = []
  // Tokens of each lineage's most recent wording, so a slowly-drifting sentence keeps matching itself.
  const lineageTokens: Set<string>[] = []

  for (const [index, snapshot] of perVersion.entries()) {
    const claimed = new Set<number>()
    for (const unit of snapshot.units) {
      let bestScore = 0
      let bestLineage = -1
      for (const [id, lineage] of lineages.entries()) {
        if (claimed.has(id)) continue
        if (index - lineage.lastSeenIndex > options.gapTolerance + 1) continue
        const tokens = lineageTokens[id]
        if (tokens === undefined) continue
        const score = similarity(unit.tokens, tokens)
        if (score > bestScore) {
          bestScore = score
          bestLineage = id
        }
      }

      if (bestLineage >= 0 && bestScore >= options.similarity) {
        const lineage = lineages[bestLineage]
        if (lineage === undefined) continue
        claimed.add(bestLineage)
        lineage.versions.push(snapshot.version)
        lineage.lastSeenIndex = index
        if (lineage.current !== unit.text) {
          lineage.variants.push({ version: snapshot.version, text: unit.text })
          lineage.current = unit.text
          lineageTokens[bestLineage] = unit.tokens
        }
      } else {
        lineages.push({
          versions: [snapshot.version],
          variants: [{ version: snapshot.version, text: unit.text }],
          current: unit.text,
          lastSeenIndex: index,
        })
        lineageTokens.push(unit.tokens)
        claimed.add(lineages.length - 1)
      }
    }
  }
  return lineages
}

export type Snapshot = { version: string; units: Unit[]; bytes: number; sha: string }

async function loadModel(outDir: string, model: string): Promise<Snapshot[]> {
  const snapshots: Snapshot[] = []
  for (const entry of await readdir(outDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === EXCLUDED_SUBDIR) continue
    const file = Bun.file(join(outDir, entry.name, `${model}.md`))
    if (!(await file.exists())) continue
    const { record, promptText } = parseCapture(await file.text())
    if (record.status !== 'captured') continue
    snapshots.push({
      version: record.cliVersion,
      units: unitsOf(promptText),
      bytes: record.promptBytes,
      sha: record.promptSha256 ?? '',
    })
  }
  snapshots.sort((left, right) => compareVersions(left.version, right.version))
  return snapshots
}

/** Fraction of sentences two prompts share — an interpretable document-level distance. */
function documentSimilarity(left: Unit[], right: Unit[]): number {
  const leftText = new Set(left.map(unit => unit.text))
  const rightText = new Set(right.map(unit => unit.text))
  let shared = 0
  for (const text of leftText) if (rightText.has(text)) shared += 1
  const union = leftText.size + rightText.size - shared
  return union === 0 ? 1 : shared / union
}

function parseArgs(argv: string[]): {
  outDir: string
  model: string
  top: number
  minSpan: number
  similarity: number
  gapTolerance: number
  trace: string | null
  whole: boolean
  cliff: number
} {
  const value = (flag: string, fallback: string) => {
    const index = argv.indexOf(flag)
    return index >= 0 ? (argv[index + 1] ?? fallback) : fallback
  }
  const positional = argv.filter((arg, index) => !arg.startsWith('-') && !argv[index - 1]?.startsWith('-'))
  return {
    outDir: positional[0] ?? settings.sdkTree,
    model: value('-m', 'claude-opus-5'),
    top: Number(value('--top', '30')),
    minSpan: Number(value('--min-span', '2')),
    similarity: Number(value('--similarity', String(DEFAULT_SIMILARITY))),
    gapTolerance: Number(value('--gap', String(DEFAULT_GAP_TOLERANCE))),
    trace: argv.includes('--trace') ? value('--trace', '') : null,
    whole: argv.includes('--whole'),
    cliff: Number(value('--cliff', '0.7')),
  }
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2))
  const snapshots = await loadModel(options.outDir, options.model)
  if (snapshots.length === 0) {
    process.stderr.write(`lineage: no captures for ${options.model} under ${options.outDir}\n`)
    process.exit(1)
  }

  // --whole: the document as the unit. Sentence lineages say which instructions persist; this says
  // whether the prompt is the same document at all. A cliff is a rewrite; a freeze is a locked prompt.
  if (options.whole) {
    const total = snapshots.length
    console.log(`# Whole-prompt evolution — ${options.model}\n`)
    console.log(`${total} versions · ${snapshots[0]?.version} … ${snapshots[total - 1]?.version}\n`)

    const steps: { version: string; previous: string; sim: number; bytes: number; delta: number }[] = []
    for (let i = 1; i < total; i++) {
      const a = snapshots[i - 1]
      const b = snapshots[i]
      if (a === undefined || b === undefined) continue
      steps.push({
        version: b.version,
        previous: a.version,
        sim: documentSimilarity(a.units, b.units),
        bytes: b.bytes,
        delta: b.bytes - a.bytes,
      })
    }

    const cliffs = steps.filter(step => step.sim < options.cliff)
    console.log(`## Cliffs — a rewrite, not an edit (shared sentences < ${options.cliff})\n`)
    console.log('| at | shared | bytes | delta |')
    console.log('| --- | --- | --- | --- |')
    for (const c of cliffs) {
      console.log(`| (${c.previous}, ${c.version}] | ${(100 * c.sim).toFixed(0)}% | ${c.bytes} | ${c.delta >= 0 ? '+' : ''}${c.delta} |`)
    }

    // Generations: contiguous stretches between cliffs — periods when the prompt stayed one document.
    console.log(`\n## Generations\n`)
    console.log('| gen | versions | span | bytes first → last |')
    console.log('| --- | --- | --- | --- |')
    const boundaries = new Set(cliffs.map(c => c.version))
    let genStart = 0
    let gen = 1
    for (let i = 1; i <= total; i++) {
      const atEnd = i === total
      const version = snapshots[i]?.version
      if (!atEnd && (version === undefined || !boundaries.has(version))) continue
      const first = snapshots[genStart]
      const last = snapshots[i - 1]
      if (first && last) {
        console.log(
          `| ${gen} | ${first.version} → ${last.version} | ${i - genStart} | ${first.bytes} → ${last.bytes} |`,
        )
        gen += 1
      }
      genStart = i
    }

    // Freezes: consecutive byte-identical prompts. Long freezes precede model launches.
    const freezes: { from: string; to: string; length: number }[] = []
    let runStart = 0
    for (let i = 1; i <= total; i++) {
      const same = i < total && snapshots[i]?.sha === snapshots[runStart]?.sha
      if (same) continue
      const length = i - runStart
      const first = snapshots[runStart]
      const last = snapshots[i - 1]
      if (length >= 3 && first && last) freezes.push({ from: first.version, to: last.version, length })
      runStart = i
    }
    freezes.sort((a, b) => b.length - a.length)
    console.log(`\n## Freezes — byte-identical runs of ≥3 versions\n`)
    console.log('| versions | run |')
    console.log('| --- | --- |')
    for (const f of freezes.slice(0, 10)) console.log(`| ${f.length} | ${f.from} → ${f.to} |`)

    // Cross-model divergence at the newest captured version.
    const newest = snapshots[total - 1]?.version
    if (newest !== undefined) {
      const models: { model: string; units: Unit[]; bytes: number }[] = []
      for (const file of await readdir(join(options.outDir, newest))) {
        if (!file.endsWith('.md')) continue
        const { record, promptText } = parseCapture(await Bun.file(join(options.outDir, newest, file)).text())
        if (record.status !== 'captured') continue
        models.push({ model: file.slice(0, -3).replace('claude-', ''), units: unitsOf(promptText), bytes: record.promptBytes })
      }
      models.sort((a, b) => a.bytes - b.bytes)
      console.log(`\n## Cross-model shared sentences at ${newest}\n`)
      console.log('| model | bytes | ' + models.map(m => m.model).join(' | ') + ' |')
      console.log('| --- | --- |' + models.map(() => ' --- |').join(''))
      for (const row of models) {
        const cells = models.map(col =>
          row.model === col.model ? '—' : `${(100 * documentSimilarity(row.units, col.units)).toFixed(0)}%`,
        )
        console.log(`| ${row.model} | ${row.bytes} | ${cells.join(' | ')} |`)
      }
    }
    return
  }

  const lineages = buildLineages(snapshots, options)
  const total = snapshots.length
  const latest = snapshots[total - 1]?.version ?? ''

  const ranked = lineages
    .filter(lineage => lineage.versions.length >= options.minSpan)
    // Longest-lived first; among equals, the least-edited is the more stable instruction.
    .sort((a, b) => b.versions.length - a.versions.length || a.variants.length - b.variants.length)

  // --trace: follow one piece of content's wording history instead of summarising the corpus. This is
  // the question "how did this rule evolve" — the table can only say that it did.
  if (options.trace !== null) {
    const needle = options.trace.toLowerCase()
    const matches = lineages.filter(lineage =>
      lineage.variants.some(variant => variant.text.toLowerCase().includes(needle)),
    )
    if (matches.length === 0) {
      process.stderr.write(`lineage: no lineage matching ${JSON.stringify(options.trace)}\n`)
      process.exit(1)
    }
    for (const lineage of matches) {
      const span = lineage.versions.length
      console.log(
        `\n## ${lineage.versions[0]} → ${lineage.versions[span - 1]}  ` +
          `(${span}/${total} versions, ${lineage.variants.length - 1} edits, ` +
          `${lineage.versions[span - 1] === latest ? 'live' : 'retired'})`,
      )
      for (const [index, variant] of lineage.variants.entries()) {
        console.log(`\n  [v${index + 1}] from ${variant.version}`)
        console.log(`  ${variant.text}`)
      }
    }
    return
  }

  console.log(`# Prompt lineages — ${options.model}`)
  console.log(
    `\n${total} versions (${snapshots[0]?.version} … ${latest}) · ${lineages.length} lineages · ` +
      `similarity ≥ ${options.similarity} · gap tolerance ${options.gapTolerance}\n`,
  )

  const survivors = lineages.filter(l => l.versions.length === total)
  console.log(`Present in **every** version: ${survivors.length}`)
  console.log(`Present in ≥90%: ${lineages.filter(l => l.versions.length >= 0.9 * total).length}`)
  console.log(`Single-version (churn): ${lineages.filter(l => l.versions.length === 1).length}\n`)

  console.log('| span | % | edits | first → last | live | text |')
  console.log('| --- | --- | --- | --- | --- | --- |')
  for (const lineage of ranked.slice(0, options.top)) {
    const span = lineage.versions.length
    const first = lineage.versions[0]
    const last = lineage.versions[span - 1]
    const live = last === latest ? 'yes' : '—'
    const text = lineage.current.replace(/\|/g, '\\|').slice(0, 110)
    console.log(
      `| ${span} | ${Math.round((100 * span) / total)}% | ${lineage.variants.length - 1} | ` +
        `${first} → ${last} | ${live} | ${text} |`,
    )
  }
}

if (import.meta.main) await main()
