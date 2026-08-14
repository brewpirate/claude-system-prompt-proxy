#!/usr/bin/env bun
// Compare two captures: prompt body (section-aware) and toolset (definition-aware).
//
// The missing primitive: every question the corpus exists to answer ends in "show me the difference
// between these two captures". This does it with the confound guards built in, so an invalid comparison
// refuses instead of producing a plausible-looking lie:
//   - different entrypoints compose different prompts -> hard error (override with --force)
//   - identical shas short-circuit to "identical", no eyeballing required
//
//   bun run diff 2.1.152 2.1.154                        # one model (default) across two versions
//   bun run diff 2.1.152 2.1.154 -m claude-sonnet-5     # same, explicit model
//   bun run diff 2.1.228 -m claude-opus-5,claude-opus-4-8   # two models at one version

import { settings } from './settings.ts'
import { parseArgs } from 'node:util'
import { join } from 'node:path'
import { parseCapture, type CaptureFile } from './markdown.ts'
import { sectionsOf } from './report.ts'
import { diffRoster, loadSidecar, type ToolFingerprint } from './tools.ts'

const DEFAULT_MODEL = 'claude-opus-5'
const CONTEXT_LINES = 2

export type DiffOp = { kind: ' ' | '-' | '+'; text: string }

/** Plain LCS line diff. Captures are a few hundred lines; quadratic is fine and dependency-free. */
export function diffLines(left: string[], right: string[]): DiffOp[] {
  // lcs[i][j] = LCS length of left[i:] and right[j:]
  const lcs: number[][] = Array.from({ length: left.length + 1 }, () => new Array(right.length + 1).fill(0))
  for (let i = left.length - 1; i >= 0; i -= 1) {
    for (let j = right.length - 1; j >= 0; j -= 1) {
      lcs[i]![j] =
        left[i] === right[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!)
    }
  }
  const ops: DiffOp[] = []
  let i = 0
  let j = 0
  while (i < left.length && j < right.length) {
    if (left[i] === right[j]) {
      ops.push({ kind: ' ', text: left[i]! })
      i += 1
      j += 1
    } else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) {
      ops.push({ kind: '-', text: left[i]! })
      i += 1
    } else {
      ops.push({ kind: '+', text: right[j]! })
      j += 1
    }
  }
  while (i < left.length) ops.push({ kind: '-', text: left[i++]! })
  while (j < right.length) ops.push({ kind: '+', text: right[j++]! })
  return ops
}

/**
 * Collapse unchanged stretches to `context` lines on each side of a change, separating hunks with an
 * ellipsis. This is a report for reading, not a patch for applying, so there are no @@ line numbers.
 */
export function hunksOf(ops: DiffOp[], context: number): string[] {
  const keep = new Array<boolean>(ops.length).fill(false)
  for (const [index, op] of ops.entries()) {
    if (op.kind === ' ') continue
    for (let k = Math.max(0, index - context); k <= Math.min(ops.length - 1, index + context); k += 1) keep[k] = true
  }
  const lines: string[] = []
  let inGap = false
  for (const [index, op] of ops.entries()) {
    if (!keep[index]) {
      if (!inGap && lines.length > 0) lines.push('  …')
      inGap = true
      continue
    }
    inGap = false
    lines.push(`${op.kind === ' ' ? ' ' : op.kind} ${op.text}`)
  }
  return lines
}

type Side = {
  label: string
  record: CaptureFile['record']
  promptText: string
  sections: Map<string, string>
  tools: Map<string, ToolFingerprint> | null
}

async function loadSide(outDir: string, version: string, model: string): Promise<Side> {
  const basePath = join(outDir, version, model)
  const file = Bun.file(`${basePath}.md`)
  if (!(await file.exists())) throw new Error(`no capture at ${basePath}.md`)
  const { record, promptText } = parseCapture(await file.text())
  return {
    label: `${version}/${model}`,
    record,
    promptText,
    sections: sectionsOf(promptText),
    tools: await loadSidecar(`${basePath}.tools.json`),
  }
}

function printToolDiff(left: Side, right: Side): void {
  if (left.tools === null || right.tools === null) {
    console.log('\n## Tools: not comparable (a sidecar is missing — capture with --keep-tools)')
    return
  }
  const diff = diffRoster({ version: left.label, tools: left.tools }, { version: right.label, tools: right.tools })
  const total =
    diff.added.length + diff.removed.length + diff.renamed.length + diff.redescribed.length + diff.reschemad.length
  if (total === 0) {
    console.log(`\n## Tools: identical (${left.tools.size} tools)`)
    return
  }
  console.log(`\n## Tools (${left.tools.size} -> ${right.tools.size})`)
  for (const name of diff.added) console.log(`+ ${name}`)
  for (const name of diff.removed) console.log(`- ${name}`)
  for (const rename of diff.renamed) console.log(`~ ${rename.from} -> ${rename.to} (rename, schema unchanged)`)
  for (const name of diff.reschemad) console.log(`~ ${name} (input_schema changed)`)
  for (const name of diff.redescribed) console.log(`~ ${name} (description reworded)`)
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    options: {
      model: { type: 'string', short: 'm' },
      out: { type: 'string', short: 'o' },
      force: { type: 'boolean' },
    },
    allowPositionals: true,
  })

  const versions = positionals
  const models = (values.model ?? DEFAULT_MODEL).split(',').map(entry => entry.trim()).filter(Boolean)
  const outDir = values.out ?? settings.sdkTree

  // Two shapes: (vA vB, one model) or (v, two models). Anything else is ambiguous.
  let pair: [[string, string], [string, string]]
  if (versions.length === 2 && models.length === 1) {
    pair = [[versions[0]!, models[0]!], [versions[1]!, models[0]!]]
  } else if (versions.length === 1 && models.length === 2) {
    pair = [[versions[0]!, models[0]!], [versions[0]!, models[1]!]]
  } else {
    throw new Error(
      'usage: diff <versionA> <versionB> [-m model]   or   diff <version> -m modelA,modelB',
    )
  }

  const [left, right] = await Promise.all([loadSide(outDir, ...pair[0]), loadSide(outDir, ...pair[1])])

  // Different entrypoints compose different prompts; their diff measures the entrypoint, not the change.
  const entrypoints = [left.record.ccEntrypoint ?? 'unknown', right.record.ccEntrypoint ?? 'unknown']
  if (entrypoints[0] !== entrypoints[1] && values.force !== true) {
    throw new Error(
      `refusing to diff across entrypoints (${left.label}=${entrypoints[0]}, ${right.label}=${entrypoints[1]}) — the result would measure the entrypoint, not the change. Override with --force.`,
    )
  }

  console.log(`# ${left.label}  vs  ${right.label}`)
  console.log(
    `${left.record.promptBytes}B -> ${right.record.promptBytes}B (${right.record.promptBytes - left.record.promptBytes >= 0 ? '+' : ''}${right.record.promptBytes - left.record.promptBytes}B), entrypoint ${entrypoints[0]}${entrypoints[0] !== entrypoints[1] ? ` vs ${entrypoints[1]} (FORCED)` : ''}`,
  )

  if (left.record.promptSha256 === right.record.promptSha256) {
    console.log('\n## Prompt: identical (same sha256)')
  } else {
    const added = [...right.sections.keys()].filter(name => !left.sections.has(name))
    const removed = [...left.sections.keys()].filter(name => !right.sections.has(name))
    const changed = [...right.sections.keys()].filter(
      name => left.sections.has(name) && left.sections.get(name) !== right.sections.get(name),
    )
    console.log(`\n## Prompt sections: ${added.length} added, ${removed.length} removed, ${changed.length} changed`)
    for (const name of added) console.log(`+ ${name}`)
    for (const name of removed) console.log(`- ${name}`)

    // Body diff per changed section keeps hunks anchored to the harness's own structure.
    for (const name of changed) {
      console.log(`\n### ~ ${name}`)
      const ops = diffLines(left.sections.get(name)!.split('\n'), right.sections.get(name)!.split('\n'))
      for (const line of hunksOf(ops, CONTEXT_LINES)) console.log(line)
    }
  }

  printToolDiff(left, right)
}

if (import.meta.main) {
  await main().catch((error: unknown) => {
    process.stderr.write(`diff: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  })
}
