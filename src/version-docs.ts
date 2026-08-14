#!/usr/bin/env bun
// Per-version release docs -> docs/versions/<version>.md, one per captured version.
//
// The dossiers slice by model; this slices by RELEASE — the unit Anthropic actually ships. Each doc
// answers: when did this version ship, what measurably changed in both instruction channels on both
// entrypoints, what did the changelog admit to, and how do I reproduce every claim. The changelog
// cross-reference is the project's signature finding (prompt text is a silent channel) computed per
// version instead of asserted in aggregate.

import { settings } from './settings.ts'
import { readdir, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { parseCapture, sha256 } from './markdown.ts'
import { sectionsOf, normalizePrompt } from './report.ts'
import { diffRoster, loadSidecar, type ToolFingerprint } from './tools.ts'
import { compareVersions } from './versions.ts'

const EXCLUDED_SUBDIR = '_excluded'
const OUTPUT_DIR = settings.docsVersionsDir
const VERSIONS_JSON = settings.versionsJson
const CHANGELOG_CACHE = settings.changelogCache
const CHANGELOG_URL = 'https://raw.githubusercontent.com/anthropics/claude-code/main/CHANGELOG.md'

/** Same curated table as models.ts — launches are changelog/analysis facts, not derivable from captures. */
const LAUNCH_BUILDS: Record<string, string> = {
  '2.1.31': 'Opus 4.6 launch [V freeze-window]',
  '2.1.45': 'Sonnet 4.6 launch [V single-model signature]',
  '2.1.111': 'Opus 4.7 launch [V clear-out event]',
  '2.1.154': 'Opus 4.8 launch + Harness rewrite [C changelog]',
  '2.1.166': 'Fable 5 launch [I first post-freeze]',
  '2.1.191': 'Sonnet 5 launch [I first post-freeze]',
  '2.1.219': 'Opus 5 GA [C changelog]',
}

/** One model's capture at one version, reduced to what change detection needs. */
type ModelState = {
  bytes: number
  sha: string
  sections: Map<string, string>
  tools: Map<string, ToolFingerprint> | null
}

type TreeState = Map<string, ModelState>

const GLYPH = { add: '🟢', remove: '🔴', change: '🟠' } as const

async function loadTreeVersion(tree: string, version: string): Promise<TreeState | null> {
  const dir = join(tree, version)
  let files: string[]
  try {
    files = await readdir(dir)
  } catch {
    return null
  }
  const state: TreeState = new Map()
  for (const file of files) {
    if (!file.endsWith('.md')) continue
    const { record, promptText } = parseCapture(await Bun.file(join(dir, file)).text())
    if (record.status !== 'captured') continue
    state.set(file.replace(/\.md$/, ''), {
      bytes: record.promptBytes,
      sha: sha256(normalizePrompt(promptText)),
      sections: sectionsOf(promptText),
      tools: await loadSidecar(join(dir, file.replace(/\.md$/, '.tools.json'))),
    })
  }
  return state.size > 0 ? state : null
}

/** Changelog entries per version, parsed from the cached upstream CHANGELOG.md. */
async function loadChangelog(): Promise<Map<string, string[]>> {
  let text: string | null = null
  const cache = Bun.file(CHANGELOG_CACHE)
  if (await cache.exists()) text = await cache.text()
  if (text === null || process.argv.includes('--fetch')) {
    try {
      const fetched = await fetch(CHANGELOG_URL)
      if (fetched.ok) {
        text = await fetched.text()
        await Bun.write(CHANGELOG_CACHE, text)
      }
    } catch {
      // Offline: the cache (possibly stale) is what there is; docs mark missing entries as such.
    }
  }
  const entries = new Map<string, string[]>()
  if (text === null) return entries
  let current: string | null = null
  for (const line of text.split('\n')) {
    const heading = line.match(/^## (\d+\.\d+\.\d+\S*)/)
    if (heading !== null) {
      current = heading[1]!
      entries.set(current, [])
      continue
    }
    if (current !== null && line.startsWith('- ')) entries.get(current)!.push(line.slice(2))
  }
  return entries
}

/** Per-tree change summary between two versions; null previous means nothing to compare against. */
function treeChanges(previous: TreeState | null, current: TreeState): {
  promptChanged: string[]
  lines: string[]
  toolNamesTouched: Set<string>
} {
  const promptChanged: string[] = []
  const lines: string[] = []
  const toolNamesTouched = new Set<string>()
  const bySignature = new Map<string, string[]>()
  if (previous === null) return { promptChanged, lines, toolNamesTouched }

  for (const [model, state] of [...current.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const before = previous.get(model)
    if (before === undefined) continue

    const parts: string[] = []
    if (before.sha !== state.sha) {
      promptChanged.push(model)
      const added = [...state.sections.keys()].filter(s => !before.sections.has(s))
      const removed = [...before.sections.keys()].filter(s => !state.sections.has(s))
      const reworded = [...state.sections.keys()].filter(
        s => before.sections.has(s) && before.sections.get(s) !== state.sections.get(s),
      )
      const delta = state.bytes - before.bytes
      const pieces: string[] = [`${delta >= 0 ? '+' : ''}${delta}B`]
      if (added.length > 0) pieces.push(`${GLYPH.add} +[${added.join(', ')}]`)
      if (removed.length > 0) pieces.push(`${GLYPH.remove} −[${removed.join(', ')}]`)
      if (reworded.length > 0) pieces.push(`${GLYPH.change} ~[${reworded.join(', ')}]`)
      parts.push(`prompt ${pieces.join(' ')}`)
    }

    if (before.tools !== null && state.tools !== null) {
      const diff = diffRoster({ version: 'a', tools: before.tools }, { version: 'b', tools: state.tools })
      const toolPieces: string[] = []
      if (diff.added.length > 0) toolPieces.push(`${GLYPH.add} +[${diff.added.join(', ')}]`)
      if (diff.removed.length > 0) toolPieces.push(`${GLYPH.remove} −[${diff.removed.join(', ')}]`)
      for (const rename of diff.renamed) toolPieces.push(`${rename.from}→${rename.to}`)
      if (diff.reschemad.length > 0) toolPieces.push(`${GLYPH.change} schema[${diff.reschemad.join(', ')}]`)
      if (diff.redescribed.length > 0) toolPieces.push(`${GLYPH.change} desc[${diff.redescribed.join(', ')}]`)
      for (const name of [...diff.added, ...diff.removed, ...diff.reschemad, ...diff.redescribed]) {
        toolNamesTouched.add(name)
      }
      for (const rename of diff.renamed) {
        toolNamesTouched.add(rename.from)
        toolNamesTouched.add(rename.to)
      }
      if (toolPieces.length > 0) parts.push(`tools ${toolPieces.join(' ')}`)
    }

    if (parts.length > 0) {
      const signature = parts.join(' · ')
      const group = bySignature.get(signature) ?? []
      group.push(model)
      bySignature.set(signature, group)
    }
  }

  // Fleet-wide changes collapse to one line; the distinct model is the news, not the repetition
  // (measured: the GA doc rendered 18 identical rows before this, burying the one launch patch).
  const total = current.size
  for (const [signature, group] of [...bySignature.entries()].sort((a, b) => b[1].length - a[1].length)) {
    if (group.length === total) lines.push(`- **all ${total} models**: ${signature}`)
    else if (group.length > total / 2) {
      const except = [...current.keys()].filter(model => !group.includes(model)).sort()
      lines.push(`- **${group.length} models** (all except ${except.map(m => `\`${m}\``).join(', ')}): ${signature}`)
    } else {
      lines.push(`- ${group.map(m => `\`${m}\``).join(', ')}: ${signature}`)
    }
  }
  return { promptChanged, lines, toolNamesTouched }
}

function elapsed(fromDate: string | undefined, toDate: string | undefined): string {
  if (fromDate === undefined || toDate === undefined) return '?'
  const days = Math.round((Date.parse(toDate) - Date.parse(fromDate)) / 86_400_000)
  if (days === 0) return 'same day'
  if (days === 1) return '1 day'
  return `${days} days`
}

async function main(): Promise<void> {
  const only = process.argv.slice(2).find(arg => /^\d+\.\d+\.\d+/.test(arg)) ?? null
  const sdkTree = settings.sdkTree
  const cliTree = settings.cliTree
  const dates: Record<string, string> = await Bun.file(VERSIONS_JSON)
    .json()
    .catch(() => ({}))
  const changelog = await loadChangelog()
  await mkdir(OUTPUT_DIR, { recursive: true })

  const versions = (await readdir(sdkTree, { withFileTypes: true }))
    .filter(entry => entry.isDirectory() && entry.name !== EXCLUDED_SUBDIR)
    .map(entry => entry.name)
    .sort(compareVersions)

  let previousSdk: TreeState | null = null
  let previousCli: TreeState | null = null
  let previousCliVersion: string | null = null
  let written = 0

  const indexRows: {
    version: string
    date: string | null
    promptChanged: number
    tools: string[]
    launch: string | null
  }[] = []
  for (const [index, version] of versions.entries()) {
    const sdk = await loadTreeVersion(sdkTree, version)
    if (sdk === null) continue
    const cli = await loadTreeVersion(cliTree, version)

    // Comparison bases move even when this doc is skipped, so gaps never smear diffs across them.
    const sdkChanges = treeChanges(previousSdk, sdk)
    const cliChanges = cli !== null ? treeChanges(previousCli, cli) : null
    const cliBase = previousCliVersion

    const shouldWrite = only === null || only === version
    if (shouldWrite) {
      const prev = index > 0 ? versions[index - 1]! : null
      const next = index < versions.length - 1 ? versions[index + 1]! : null
      const entries = changelog.get(version) ?? []
      const models = [...sdk.keys()].sort()

      const lines: string[] = [
        `# ${version} — ${dates[version] ?? 'date unknown'}`,
        '',
        [
          prev !== null ? `prev [${prev}](${prev}.md) (${elapsed(dates[prev], dates[version])} earlier)` : 'first captured version',
          next !== null ? `next [${next}](${next}.md) (${elapsed(dates[version], dates[next])} later)` : 'newest captured version',
        ].join(' · '),
        '',
      ]
      if (LAUNCH_BUILDS[version] !== undefined) lines.push(`**${LAUNCH_BUILDS[version]}**`, '')

      // Index. Headings below are deliberately static text so these anchors never drift — dynamic
      // heading text (version numbers, em dashes) slugs unpredictably across renderers.
      lines.push(
        '[At a glance](#at-a-glance) · [SDK changes](#sdk-changes) · [Interactive CLI changes](#interactive-cli-changes) · [Changelog](#changelog) · [Captures](#captures)',
        '',
      )

      // At-a-glance + the per-version silence metric.
      const measuredTools = new Set([...sdkChanges.toolNamesTouched, ...(cliChanges?.toolNamesTouched ?? [])])
      const changelogText = entries.join('\n')
      // "system prompt" LITERAL only: bare /prompt/ matches "permission prompt" and "input prompt"
      // bullets, which minted 51 false "possibly mentioned" verdicts — the exact class of error this
      // metric exists to expose in others.
      const promptMentioned = /system prompt/i.test(changelogText)
      const toolsMentioned = [...measuredTools].filter(name =>
        new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(changelogText),
      )
      const measuredPrompt = sdkChanges.promptChanged.length + (cliChanges?.promptChanged.length ?? 0)
      lines.push('## At a glance', '')
      lines.push(`- prompts changed: ${sdkChanges.promptChanged.length}/${models.length} models (sdk)${cliChanges !== null ? `, ${cliChanges.promptChanged.length} (cli)` : ''}`)
      lines.push(`- tools touched: ${measuredTools.size > 0 ? [...measuredTools].sort().join(', ') : 'none'}`)
      lines.push(
        `- changelog coverage: ${entries.length} entries; ` +
          `prompt changes ${measuredPrompt > 0 ? (promptMentioned ? 'mentioned ("system prompt" appears)' : '**not mentioned**') : 'n/a'}; ` +
          `tools mentioned by name: ${measuredTools.size === 0 ? 'n/a' : toolsMentioned.length > 0 ? toolsMentioned.join(', ') : `**0 of ${measuredTools.size}**`}`,
      )
      lines.push('')

      lines.push('## SDK changes', '')
      lines.push(`Measured against ${prev ?? '(no earlier capture)'}, sdk-cli entrypoint:`, '')
      lines.push(...(sdkChanges.lines.length > 0 ? sdkChanges.lines : ['- none measured']), '')
      lines.push('## Interactive CLI changes', '')
      if (cliChanges === null) {
        lines.push('_No interactive capture at this version._', '')
      } else {
        lines.push(
          `Measured against ${cliBase ?? '(no earlier capture)'}${cliBase !== null && cliBase !== prev ? ' — intermediate versions uncaptured on this entrypoint' : ''}:`,
          '',
        )
        lines.push(...(cliChanges.lines.length > 0 ? cliChanges.lines : ['- none measured']), '')
      }

      lines.push('## Changelog', '')
      if (entries.length === 0) lines.push('_No changelog entry (or changelog cache unavailable)._', '')
      else {
        lines.push(`${entries.length} entries:`, '')
        for (const entry of entries) lines.push(`- ${entry}`)
        lines.push('')
      }

      lines.push('## Captures', '')
      lines.push('| model | sdk prompt | sdk tools | cli prompt | cli tools | dossier |')
      lines.push('| --- | --- | --- | --- | --- | --- |')
      for (const model of models) {
        // Evidence links derive from settings so a tree move cannot silently break them. These docs
        // live two levels below repo root (docs/versions/<v>.md).
        const sdkBase = `../../${settings.sdkTree.replace(/^\.\//, '')}`
        const cliBase = `../../${settings.cliTree.replace(/^\.\//, '')}`
        const sdkTools = sdk.get(model)!.tools !== null ? `[tools](${sdkBase}/${version}/${model}.tools.json)` : '—'
        const hasCli = cli?.has(model) ?? false
        const cliPrompt = hasCli ? `[prompt](${cliBase}/${version}/${model}.md)` : '—'
        const cliTools = hasCli && cli!.get(model)!.tools !== null ? `[tools](${cliBase}/${version}/${model}.tools.json)` : '—'
        lines.push(
          `| ${model} | [prompt](${sdkBase}/${version}/${model}.md) | ${sdkTools} | ${cliPrompt} | ${cliTools} | [dossier](../models/${model}.md) |`,
        )
      }
      lines.push('')
      lines.push('Reproduce: `bun run diff <prev> <this> -m <model>` for any row above; era/glyph legend as in the model dossiers.')
      lines.push('')

      await Bun.write(join(OUTPUT_DIR, `${version}.md`), `${lines.join('\n')}\n`)
      written += 1
    }

    indexRows.push({
      version,
      date: dates[version] ?? null,
      promptChanged: sdkChanges.promptChanged.length,
      tools: [...sdkChanges.toolNamesTouched].sort(),
      launch: LAUNCH_BUILDS[version] ?? null,
    })

    previousSdk = sdk
    if (cli !== null) {
      previousCli = cli
      previousCliVersion = version
    }
  }

  // The index is what makes 389 files navigable: 172 are quiet, and nobody should click through
  // them to find that out. Newest first — the recent releases are the ones people come for.
  if (only === null) {
    const indexLines = [
      '# Version docs',
      '',
      'One doc per captured CLI version. **changes** counts models whose sdk prompt changed at that',
      'version; quiet rows are releases that shipped no instruction changes at all.',
      '',
      '| version | published | prompt changes | tools touched | launch |',
      '| --- | --- | ---: | --- | --- |',
    ]
    for (const row of [...indexRows].reverse()) {
      const marker = row.promptChanged > 0 || row.tools.length > 0 ? `**[${row.version}](${row.version}.md)**` : `[${row.version}](${row.version}.md)`
      indexLines.push(
        `| ${marker} | ${row.date ?? '—'} | ${row.promptChanged > 0 ? row.promptChanged : ''} | ${row.tools.join(', ')} | ${row.launch ?? ''} |`,
      )
    }
    await Bun.write(join(OUTPUT_DIR, 'README.md'), `${indexLines.join('\n')}\n`)
  }

  process.stderr.write(`version-docs: wrote ${written} docs to ${OUTPUT_DIR}\n`)
}

if (import.meta.main) await main()
