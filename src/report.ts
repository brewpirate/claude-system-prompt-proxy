#!/usr/bin/env bun
// Section-level evolution report over a captures directory.
//
// The charting question is thematic, not byte-level: which sections a CLI version composes for a model,
// and what each transition added, removed, or rewrote. Sections are the harness's own unit (source:
// the dynamic-section registry in constants/prompts.ts), so top-level markdown headings are a stable
// ontology rather than an invented one. Byte diffs answer "did it change"; this answers "what changed".

import { settings } from './settings.ts'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { parseCapture, sha256 } from './markdown.ts'
import { compareVersions } from './versions.ts'

const EXCLUDED_SUBDIR = '_excluded'

type CaptureRow = {
  version: string
  bytes: number
  family: string
  /** sha256 of the NORMALIZED prompt (8 hex) — equal shas mean equal prompts, noise excluded. */
  sha: string
  /** section name -> its content, in document order */
  sections: Map<string, string>
  /** tool name -> sha of its full definition; null when no .tools.json was kept for this run */
  tools: Map<string, string> | null
}

/**
 * Strip the capture-environment lines before hashing, so a sha compares PROMPT CONTENT and not the
 * circumstances of the capture. Both replacements are measured confounds (see standing caveats in
 * docs/prompt-evolution.md):
 *   - `OS Version:` differs between host and docker captures (kernel line)
 *   - `Today's date:` exists in prompts before the 2.1.55 restructure, so cross-day captures of the
 *     SAME build differ raw (measured: it inflated 1.0.x churn from 22% to 41%)
 * The raw byte-exact sha remains in each capture's `prompt_sha256` frontmatter; this one answers
 * "did the prompt change", that one answers "is this file intact".
 */
export function normalizePrompt(promptText: string): string {
  return promptText
    .replace(/^( - )?OS Version: .*$/m, 'OS Version: <normalized>')
    .replace(/^Today's date: .*$/m, "Today's date: <normalized>")
}

/**
 * Split a prompt into top-level markdown sections; content before the first heading is '(intro)'.
 * Values are the section CONTENT — report.ts only compares them for equality, and diff.ts needs the
 * text itself to show what changed.
 */
export function sectionsOf(promptText: string): Map<string, string> {
  const sections = new Map<string, string>()
  let name = '(intro)'
  let buffer: string[] = []
  const flush = () => {
    const content = buffer.join('\n')
    if (content.trim().length > 0 || name !== '(intro)') sections.set(name, content)
  }
  for (const line of promptText.split('\n')) {
    if (line.startsWith('# ')) {
      flush()
      name = line.slice(2).trim()
      buffer = []
    } else {
      buffer.push(line)
    }
  }
  flush()
  return sections
}

/** The prompt family, from its identity line / leading structure. */
export function familyOf(promptText: string, sections: Map<string, string>): string {
  const firstHeading = [...sections.keys()].find(k => k !== '(intro)')
  if (firstHeading === 'Harness') return 'harness'
  if (promptText.startsWith('You are Claude Code')) return 'claude-code'
  if (promptText.startsWith('You are a Claude agent')) return 'sdk-legacy'
  return 'other'
}

async function loadRows(outDir: string): Promise<Map<string, CaptureRow[]>> {
  const byModel = new Map<string, CaptureRow[]>()
  const entries = await readdir(outDir, { withFileTypes: true })
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === EXCLUDED_SUBDIR) continue
    for (const file of await readdir(join(outDir, entry.name))) {
      if (!file.endsWith('.md')) continue
      const { record, promptText } = parseCapture(await Bun.file(join(outDir, entry.name, file)).text())
      if (record.status !== 'captured') continue
      const sections = sectionsOf(promptText)
      // The tools sidecar exists only for --keep-tools runs; its absence is "unknown", never "no tools".
      const toolsFile = Bun.file(join(outDir, entry.name, file.replace(/\.md$/, '.tools.json')))
      let tools: Map<string, string> | null = null
      if (await toolsFile.exists()) {
        tools = new Map()
        const rawTools = await toolsFile.json()
        for (const [index, tool] of (Array.isArray(rawTools) ? rawTools : []).entries()) {
          const name =
            tool !== null && typeof tool === 'object' && 'name' in tool && typeof tool.name === 'string'
              ? tool.name
              : `(unnamed-${index})`
          tools.set(name, sha256(JSON.stringify(tool)).slice(0, 8))
        }
      }
      const row: CaptureRow = {
        version: record.cliVersion,
        bytes: record.promptBytes,
        family: familyOf(promptText, sections),
        sha: sha256(normalizePrompt(promptText)).slice(0, 8),
        sections,
        tools,
      }
      const rows = byModel.get(record.requestedModel) ?? []
      rows.push(row)
      byModel.set(record.requestedModel, rows)
    }
  }
  for (const rows of byModel.values()) rows.sort((a, b) => compareVersions(a.version, b.version))
  return byModel
}

function transitionLine(previous: CaptureRow, current: CaptureRow): string | null {
  const added = [...current.sections.keys()].filter(s => !previous.sections.has(s))
  const removed = [...previous.sections.keys()].filter(s => !current.sections.has(s))
  const changed = [...current.sections.keys()].filter(
    s => previous.sections.has(s) && previous.sections.get(s) !== current.sections.get(s),
  )
  // Tool diffs only when both sides carry the sidecar: absence means --keep-tools was off, not zero tools.
  const toolDiff = { added: [] as string[], removed: [] as string[], changed: [] as string[] }
  if (previous.tools !== null && current.tools !== null) {
    const previousTools = previous.tools
    const currentTools = current.tools
    toolDiff.added = [...currentTools.keys()].filter(t => !previousTools.has(t))
    toolDiff.removed = [...previousTools.keys()].filter(t => !currentTools.has(t))
    toolDiff.changed = [...currentTools.keys()].filter(
      t => previousTools.has(t) && previousTools.get(t) !== currentTools.get(t),
    )
  }
  const toolChanges = toolDiff.added.length + toolDiff.removed.length + toolDiff.changed.length
  if (added.length === 0 && removed.length === 0 && changed.length === 0 && toolChanges === 0) return null
  const parts = [`${previous.version} -> ${current.version}:`]
  if (previous.family !== current.family) parts.push(`FAMILY ${previous.family} -> ${current.family}`)
  if (added.length > 0) parts.push(`+[${added.join(', ')}]`)
  if (removed.length > 0) parts.push(`-[${removed.join(', ')}]`)
  if (changed.length > 0) parts.push(`~[${changed.join(', ')}]`)
  if (toolDiff.added.length > 0) parts.push(`tools+[${toolDiff.added.join(', ')}]`)
  if (toolDiff.removed.length > 0) parts.push(`tools-[${toolDiff.removed.join(', ')}]`)
  if (toolDiff.changed.length > 0) parts.push(`tools~[${toolDiff.changed.join(', ')}]`)
  return parts.join('  ')
}

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  const modelFilter = args.includes('-m') ? args[args.indexOf('-m') + 1] : null
  const outDir = args.find((arg, i) => arg !== '-m' && args[i - 1] !== '-m') ?? settings.sdkTree

  const byModel = await loadRows(outDir)
  const models = [...byModel.keys()].filter(m => modelFilter === null || m === modelFilter).sort()
  if (models.length === 0) {
    process.stderr.write(`report: no captured runs found under ${outDir}\n`)
    process.exit(1)
  }

  for (const model of models) {
    const rows = byModel.get(model) ?? []
    console.log(`## ${model}\n`)
    console.log('| version | family | bytes | sha | sections | tools |')
    console.log('| --- | --- | --- | --- | --- | --- |')
    for (const row of rows) {
      console.log(
        `| ${row.version} | ${row.family} | ${row.bytes} | ${row.sha} | ${row.sections.size} | ${row.tools?.size ?? '?'} |`,
      )
    }
    console.log('\nTransitions (+added -removed ~rewritten):\n')
    let changes = 0
    for (let i = 1; i < rows.length; i++) {
      const previous = rows[i - 1]
      const current = rows[i]
      if (previous === undefined || current === undefined) continue
      const line = transitionLine(previous, current)
      if (line !== null) {
        console.log(`- ${line}`)
        changes += 1
      }
    }
    if (changes === 0) console.log('- none')
    console.log('')
  }
}

if (import.meta.main) await main()
