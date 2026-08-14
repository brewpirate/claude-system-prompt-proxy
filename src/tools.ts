#!/usr/bin/env bun
// Tool-definition evolution report over a captures directory -> docs/tools.md.
//
// report.ts answers "which sections changed"; this answers the same question for the OTHER half of what
// the CLI sends: the tool definitions. Tools carry their own prompts (a Task tool description embeds the
// whole agent roster) and their own contracts (input schemas), and both change independently of the
// system prompt — the 2.1.154 event moved 20 KB out of the prompt while the toolset GREW. A tracker that
// only watches prompt bytes misses half the story.
//
// Description changes and schema changes are tracked separately: a reworded description is prompt
// engineering, a changed input_schema is an interface change. Conflating them would bury the rare,
// load-bearing schema changes under routine description churn.

import { settings } from './settings.ts'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { sha256 } from './markdown.ts'
import { compareVersions } from './versions.ts'

const EXCLUDED_SUBDIR = '_excluded'
const DEFAULT_REFERENCE_MODEL = 'claude-opus-5'
const OUTPUT_PATH = settings.toolsDoc

const ToolDefinition = z.looseObject({
  name: z.string().min(1),
  description: z.string().optional(),
  input_schema: z.unknown().optional(),
})

export type ToolFingerprint = {
  /** sha of the description alone — changes here are prompt engineering. */
  descriptionSha: string
  /** sha of the input_schema alone — changes here are interface changes. */
  schemaSha: string
  descriptionBytes: number
}

export type VersionToolset = {
  version: string
  tools: Map<string, ToolFingerprint>
}

export type RosterDiff = {
  added: string[]
  removed: string[]
  redescribed: string[]
  reschemad: string[]
  /** removed+added pairs in the same transition whose schema is identical — a rename, not a new tool. */
  renamed: { from: string; to: string }[]
}

/** Diff two adjacent toolsets. Rename detection pairs a removal with an addition sharing a schema sha. */
export function diffRoster(previous: VersionToolset, current: VersionToolset): RosterDiff {
  const added = [...current.tools.keys()].filter(name => !previous.tools.has(name))
  const removed = [...previous.tools.keys()].filter(name => !current.tools.has(name))

  const renamed: { from: string; to: string }[] = []
  for (const from of [...removed]) {
    const fromSchema = previous.tools.get(from)!.schemaSha
    // Only an UNAMBIGUOUS pairing counts: trivial schemas (empty object) can collide across unrelated
    // tools, and a wrong rename is worse than reporting a removal plus an addition.
    const matches = added.filter(name => current.tools.get(name)!.schemaSha === fromSchema)
    if (matches.length === 1) {
      renamed.push({ from, to: matches[0]! })
      removed.splice(removed.indexOf(from), 1)
      added.splice(added.indexOf(matches[0]!), 1)
    }
  }

  const surviving = [...current.tools.keys()].filter(name => previous.tools.has(name))
  return {
    added,
    removed,
    renamed,
    redescribed: surviving.filter(
      name => previous.tools.get(name)!.descriptionSha !== current.tools.get(name)!.descriptionSha,
    ),
    reschemad: surviving.filter(
      name => previous.tools.get(name)!.schemaSha !== current.tools.get(name)!.schemaSha,
    ),
  }
}

export type Lifespan = {
  name: string
  firstVersion: string
  lastVersion: string
  versionsPresent: number
  descriptionRevisions: number
  schemaRevisions: number
  /** Present in the newest toolset of the sequence. */
  active: boolean
}

/** Follow every tool name through a version sequence. */
export function lifespansOf(sequence: VersionToolset[]): Lifespan[] {
  const spans = new Map<string, Lifespan & { lastFingerprint: ToolFingerprint }>()
  const newestVersion = sequence.at(-1)?.version
  for (const { version, tools } of sequence) {
    for (const [name, fingerprint] of tools) {
      const span = spans.get(name)
      if (span === undefined) {
        spans.set(name, {
          name,
          firstVersion: version,
          lastVersion: version,
          versionsPresent: 1,
          descriptionRevisions: 0,
          schemaRevisions: 0,
          active: version === newestVersion,
          lastFingerprint: fingerprint,
        })
        continue
      }
      span.lastVersion = version
      span.versionsPresent += 1
      span.active = version === newestVersion
      if (span.lastFingerprint.descriptionSha !== fingerprint.descriptionSha) span.descriptionRevisions += 1
      if (span.lastFingerprint.schemaSha !== fingerprint.schemaSha) span.schemaRevisions += 1
      span.lastFingerprint = fingerprint
    }
  }
  return [...spans.values()].map(({ lastFingerprint, ...span }) => span)
}

/** Fingerprint a parsed sidecar. Shared with diff.ts so both fingerprint tools identically. */
export function fingerprintTools(definitions: z.infer<typeof ToolDefinition>[]): Map<string, ToolFingerprint> {
  const tools = new Map<string, ToolFingerprint>()
  for (const tool of definitions) {
    tools.set(tool.name, {
      descriptionSha: sha256(tool.description ?? ''),
      schemaSha: sha256(JSON.stringify(tool.input_schema ?? null)),
      descriptionBytes: Buffer.byteLength(tool.description ?? '', 'utf8'),
    })
  }
  return tools
}

/** Parse and fingerprint one .tools.json sidecar; null when the file is absent or malformed. */
export async function loadSidecar(path: string): Promise<Map<string, ToolFingerprint> | null> {
  const file = Bun.file(path)
  if (!(await file.exists())) return null
  const parsed = z.array(ToolDefinition).safeParse(await file.json())
  return parsed.success ? fingerprintTools(parsed.data) : null
}

/**
 * Load every model's toolset sequence. Only versions whose sidecar exists appear in a sequence — the
 * sidecar is written by --keep-tools, so absence means "not recorded", never "no tools".
 */
async function loadToolsets(outDir: string): Promise<Map<string, VersionToolset[]>> {
  const byModel = new Map<string, VersionToolset[]>()
  for (const entry of await readdir(outDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === EXCLUDED_SUBDIR) continue
    for (const file of await readdir(join(outDir, entry.name))) {
      if (!file.endsWith('.tools.json')) continue
      const model = file.replace(/\.tools\.json$/, '')
      const raw = await Bun.file(join(outDir, entry.name, file)).json()
      const parsed = z.array(ToolDefinition).safeParse(raw)
      if (!parsed.success) {
        process.stderr.write(`tools: skipping malformed sidecar ${entry.name}/${file}\n`)
        continue
      }
      const tools = fingerprintTools(parsed.data)
      const rows = byModel.get(model) ?? []
      rows.push({ version: entry.name, tools })
      byModel.set(model, rows)
    }
  }
  for (const rows of byModel.values()) rows.sort((a, b) => compareVersions(a.version, b.version))
  return byModel
}

function renderEvent(diff: RosterDiff): string {
  const parts: string[] = []
  if (diff.added.length > 0) parts.push(`+${diff.added.join(' +')}`)
  if (diff.removed.length > 0) parts.push(`−${diff.removed.join(' −')}`)
  for (const rename of diff.renamed) parts.push(`${rename.from}→${rename.to}`)
  if (diff.reschemad.length > 0) parts.push(`schema: ${diff.reschemad.join(', ')}`)
  if (diff.redescribed.length > 0) parts.push(`desc: ${diff.redescribed.join(', ')}`)
  return parts.join(' · ')
}

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  const referenceModel = args.includes('-m') ? args[args.indexOf('-m') + 1]! : DEFAULT_REFERENCE_MODEL
  const outDir = args.find((arg, index) => arg !== '-m' && args[index - 1] !== '-m') ?? settings.sdkTree

  const byModel = await loadToolsets(outDir)
  const reference = byModel.get(referenceModel)
  if (reference === undefined || reference.length === 0) {
    process.stderr.write(`tools: no .tools.json sidecars for ${referenceModel} under ${outDir} (capture with --keep-tools)\n`)
    process.exit(1)
  }

  const models = [...byModel.keys()].sort()
  const newestVersion = reference.at(-1)!.version
  const generatedOn = new Date().toISOString().slice(0, 10)

  const lines = [
    '# Claude Code tool evolution',
    '',
    `What the tool definitions the CLI sends — names, descriptions, input schemas — did across`,
    `${reference.length} CLI versions (${reference[0]!.version} → ${newestVersion}), tracked separately from the`,
    'system prompt because they change independently of it.',
    '',
    `Generated ${generatedOn} by \`bun run tools\` — do not edit by hand; regenerate instead.`,
    '',
    '- **desc** revisions are description rewrites (prompt engineering); **schema** revisions are',
    '  `input_schema` changes (interface changes). They are counted separately on purpose.',
    '- A **rename** is a removal and an addition in the same transition with an identical schema —',
    '  reported as one event, not as a death and a birth.',
    `- Timeline and lifespans follow \`${referenceModel}\`; the matrix shows where models diverge.`,
    '',
    `## Current roster at ${newestVersion}`,
    '',
  ]

  // Tool × model matrix at each model's newest sidecar. Presence alone hides the real divergence —
  // models can share every tool NAME while carrying different DEFINITIONS (observed at 2.1.228: one
  // roster, ten distinct toolsets) — so each row also counts distinct definitions across models.
  const latestByModel = new Map(models.map(model => [model, byModel.get(model)!.at(-1)!]))
  const allCurrentTools = [...new Set([...latestByModel.values()].flatMap(row => [...row.tools.keys()]))].sort()
  const shortNames = models.map(model => model.replace('claude-', ''))
  lines.push(`| tool | ${shortNames.join(' | ')} | variants |`)
  lines.push(`| --- | ${models.map(() => ':---:').join(' | ')} | ---: |`)
  let divergentDefinitions = 0
  for (const tool of allCurrentTools) {
    const cells = models.map(model => (latestByModel.get(model)!.tools.has(tool) ? '✓' : '—'))
    const variants = new Set(
      models
        .map(model => latestByModel.get(model)!.tools.get(tool))
        .filter(entry => entry !== undefined)
        .map(entry => `${entry!.descriptionSha}:${entry!.schemaSha}`),
    ).size
    if (variants > 1) divergentDefinitions += 1
    lines.push(`| [${tool}](tools/${tool}.md) | ${cells.join(' | ')} | ${variants > 1 ? `**${variants}**` : '1'} |`)
  }
  const universal = allCurrentTools.filter(tool => models.every(model => latestByModel.get(model)!.tools.has(tool)))
  lines.push(
    '',
    `${allCurrentTools.length} tools across ${models.length} models: ${universal.length} on every model, ` +
      `${allCurrentTools.length - universal.length} model-specific by presence — but ${divergentDefinitions} ` +
      'diverge by DEFINITION (**variants** = distinct description+schema combinations across models).',
    '',
    `## Timeline (${referenceModel})`,
    '',
    'Only transitions that changed the toolset are listed. Adjacent versions missing a sidecar are',
    'compared across the gap.',
    '',
  )

  let events = 0
  for (let index = 1; index < reference.length; index += 1) {
    const diff = diffRoster(reference[index - 1]!, reference[index]!)
    const structural = diff.added.length + diff.removed.length + diff.renamed.length + diff.reschemad.length
    if (structural === 0 && diff.redescribed.length === 0) continue
    // Description-only churn is compressed to a count; structural events are spelled out.
    const line =
      structural > 0
        ? renderEvent(diff)
        : `desc: ${diff.redescribed.length > 3 ? `${diff.redescribed.length} tools reworded` : diff.redescribed.join(', ')}`
    lines.push(`- \`${reference[index - 1]!.version} → ${reference[index]!.version}\` ${line}`)
    events += 1
  }
  lines.push('', `${events} of ${reference.length - 1} transitions changed the toolset.`, '')

  lines.push(`## Lifespans (${referenceModel})`, '')
  lines.push('| tool | first | last | versions | desc revisions | schema revisions | |')
  lines.push('| --- | --- | --- | ---: | ---: | ---: | --- |')
  const spans = lifespansOf(reference).sort(
    (left, right) => compareVersions(left.firstVersion, right.firstVersion) || left.name.localeCompare(right.name),
  )
  for (const span of spans) {
    lines.push(
      `| [${span.name}](tools/${span.name}.md) | ${span.firstVersion} | ${span.lastVersion} | ${span.versionsPresent} | ${span.descriptionRevisions} | ${span.schemaRevisions} | ${span.active ? 'active' : '**removed**'} |`,
    )
  }
  lines.push('')

  await Bun.write(OUTPUT_PATH, `${lines.join('\n')}\n`)
  process.stderr.write(`tools: ${reference.length} versions, ${events} toolset events, ${spans.length} tools ever seen -> ${OUTPUT_PATH}\n`)
}

if (import.meta.main) await main()
