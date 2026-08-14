#!/usr/bin/env bun
// Strip environment tools from an already-captured corpus -> rewritten sidecars, frontmatter, manifest.
//
// Connector (`cp__*`) and MCP (`mcp__*`) tools are account state, not CLI surface: whether a capture
// contains the Microsoft 365 suite depends on what was wired into the capturing account that day, which
// breaks the corpus's core comparability guarantee. The proxy now filters them at capture time
// (`isEnvironmentTool` in proxy.ts — the single definition of the rule); this applies the same rule
// retroactively.
//
// Three artifacts reference the toolset and all are rewritten together, preserving the binding
// `tools_sha256 = sha256(JSON.stringify(toolsArray))`:
//   1. the .tools.json sidecar        (the definitions themselves)
//   2. the .md frontmatter            (tool_count, tools_sha256)
//   3. the manifest run record        (toolCount, toolsSha256)
//
// Idempotent: a clean corpus rewrites nothing. Prompt bodies are never touched — the connector names do
// not appear in any captured prompt, only in tool definitions.

import { settings } from './settings.ts'
import { readdir } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { z } from 'zod'
import { readManifest, writeManifestExact } from './manifest.ts'
import { parseCapture, renderCapture, sha256 } from './markdown.ts'
import { isEnvironmentTool } from './proxy.ts'
import { runKey, type RunRecord } from './record.ts'

const NamedTool = z.looseObject({ name: z.string() })

async function sidecarPaths(outDir: string): Promise<string[]> {
  const paths: string[] = []
  const pending = [outDir]
  while (pending.length > 0) {
    const dir = pending.pop()!
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) pending.push(path)
      else if (entry.name.endsWith('.tools.json')) paths.push(path)
    }
  }
  return paths.sort()
}

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  const dryRun = args.includes('--dry-run')
  const outDir = args.find(arg => arg !== '--dry-run') ?? settings.sdkTree

  const manifest = await readManifest(outDir)
  const removedByName = new Map<string, number>()
  let cleanedSidecars = 0
  let manifestUpdates = 0

  for (const sidecarPath of await sidecarPaths(outDir)) {
    const tools = z.array(NamedTool).parse(await Bun.file(sidecarPath).json())
    const native = tools.filter(tool => !isEnvironmentTool(tool.name))
    if (native.length === tools.length) continue

    cleanedSidecars += 1
    for (const tool of tools) {
      if (isEnvironmentTool(tool.name)) removedByName.set(tool.name, (removedByName.get(tool.name) ?? 0) + 1)
    }
    if (dryRun) continue

    const newSha = sha256(JSON.stringify(native))
    await Bun.write(sidecarPath, `${JSON.stringify(native, null, 2)}\n`)

    // Rebind the capture file. parseCapture/renderCapture round-trip byte-exactly (pinned in
    // markdown.test.ts), so the prompt body is untouched and only the two frontmatter keys change.
    const capturePath = sidecarPath.replace(/\.tools\.json$/, '.md')
    const { record, promptText } = parseCapture(await Bun.file(capturePath).text())
    const rebound: RunRecord = { ...record, toolsSha256: newSha, toolCount: native.length, outputPath: null }
    await Bun.write(capturePath, renderCapture(rebound, promptText))

    // And the manifest, when this capture is the run's current record (an _excluded evidence file kept
    // from a superseded attempt has no manifest row pointing at it — the sidecar rewrite alone is right).
    const run = manifest.get(runKey(record))
    if (run !== undefined && run.toolsSha256 !== null) {
      run.toolsSha256 = newSha
      run.toolCount = native.length
      manifestUpdates += 1
    }
  }

  if (!dryRun && manifestUpdates > 0) await writeManifestExact(outDir, manifest)

  const totalRemoved = [...removedByName.values()].reduce((sum, count) => sum + count, 0)
  const verb = dryRun ? 'would strip' : 'stripped'
  process.stderr.write(`clean: ${verb} ${totalRemoved} tool entries from ${cleanedSidecars} sidecars (${manifestUpdates} manifest records rebound)\n`)
  for (const [name, count] of [...removedByName.entries()].sort((a, b) => b[1] - a[1])) {
    process.stderr.write(`  ${String(count).padStart(4)}× ${name}\n`)
  }
  if (cleanedSidecars === 0) process.stderr.write(`clean: ${relative(process.cwd(), outDir) || '.'} is already clean\n`)
  else if (!dryRun) process.stderr.write('clean: regenerate the tools report: bun run tools\n')
}

if (import.meta.main) await main()
