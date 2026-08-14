#!/usr/bin/env bun
// Corpus integrity checker. Every check below corresponds to a corruption that actually happened to
// this corpus and was found by accident:
//   - a concurrent sweep clobbered 12 manifest records (manifest said excluded, disk had captures)
//   - 12 runs were healed without --keep-tools (sidecar coverage gap)
//   - account connectors contaminated 140 sidecars (cp__/mcp__ tools)
// doctor finds all of these mechanically. Exit 0 = healthy (warnings allowed), exit 1 = errors found.
//
// Severities:
//   ERROR — the corpus lies: a sha binding broken, manifest and disk disagreeing, contamination.
//   WARN  — the corpus is incomplete or awkward, but nothing recorded is false.

import { settings } from './settings.ts'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { readManifest } from './manifest.ts'
import { parseCapture, sha256 } from './markdown.ts'
import { isEnvironmentTool } from './proxy.ts'
import { runKey, type RunRecord } from './record.ts'
import { compareVersions } from './versions.ts'

const EXCLUDED_SUBDIR = '_excluded'

type Severity = 'error' | 'warn'
export type Finding = { severity: Severity; check: string; detail: string }

type DiskCapture = {
  version: string
  model: string
  relPath: string
  record: RunRecord
  promptText: string
  hasSidecar: boolean
  sidecarSha: string | null
  sidecarToolCount: number | null
  connectorTools: string[]
}

async function loadDisk(outDir: string, subdir: string | null): Promise<DiskCapture[]> {
  const captures: DiskCapture[] = []
  const base = subdir === null ? outDir : join(outDir, subdir)
  let versionDirs: string[]
  try {
    versionDirs = (await readdir(base, { withFileTypes: true }))
      .filter(entry => entry.isDirectory() && entry.name !== EXCLUDED_SUBDIR)
      .map(entry => entry.name)
  } catch {
    return []
  }

  for (const version of versionDirs) {
    for (const file of await readdir(join(base, version))) {
      if (!file.endsWith('.md')) continue
      const relPath = subdir === null ? join(version, file) : join(subdir, version, file)
      const parsedFile = parseCapture(await Bun.file(join(base, version, file)).text())
      const record: RunRecord = { ...parsedFile.record, outputPath: relPath }

      const sidecarFile = Bun.file(join(base, version, file.replace(/\.md$/, '.tools.json')))
      let sidecarSha: string | null = null
      let sidecarToolCount: number | null = null
      const connectorTools: string[] = []
      const hasSidecar = await sidecarFile.exists()
      if (hasSidecar) {
        const tools = z.array(z.looseObject({ name: z.string() })).parse(await sidecarFile.json())
        sidecarSha = sha256(JSON.stringify(tools))
        sidecarToolCount = tools.length
        for (const tool of tools) if (isEnvironmentTool(tool.name)) connectorTools.push(tool.name)
      }

      captures.push({
        version,
        model: file.replace(/\.md$/, ''),
        relPath,
        record,
        promptText: parsedFile.promptText,
        hasSidecar,
        sidecarSha,
        sidecarToolCount,
        connectorTools,
      })
    }
  }
  return captures
}

export function checkCapture(capture: DiskCapture): Finding[] {
  const findings: Finding[] = []
  const where = capture.relPath
  const { record } = capture

  // The two sha bindings are the corpus's proof system; a mismatch means some tool edited one artifact
  // without the others and every downstream comparison of this run is suspect.
  const bodySha = sha256(capture.promptText)
  if (record.promptSha256 !== null && bodySha !== record.promptSha256) {
    findings.push({ severity: 'error', check: 'prompt-sha', detail: `${where}: body sha ${bodySha.slice(0, 8)}… != frontmatter ${record.promptSha256.slice(0, 8)}…` })
  }
  const bodyBytes = Buffer.byteLength(capture.promptText, 'utf8')
  if (bodyBytes !== record.promptBytes) {
    findings.push({ severity: 'error', check: 'prompt-bytes', detail: `${where}: body is ${bodyBytes}B, frontmatter says ${record.promptBytes}B` })
  }
  if (capture.hasSidecar && record.toolsSha256 !== null && capture.sidecarSha !== record.toolsSha256) {
    findings.push({ severity: 'error', check: 'tools-sha', detail: `${where}: sidecar sha ${capture.sidecarSha?.slice(0, 8)}… != frontmatter ${record.toolsSha256.slice(0, 8)}…` })
  }
  if (capture.hasSidecar && record.toolCount !== null && capture.sidecarToolCount !== record.toolCount) {
    findings.push({ severity: 'error', check: 'tool-count', detail: `${where}: sidecar has ${capture.sidecarToolCount} tools, frontmatter says ${record.toolCount}` })
  }
  if (capture.connectorTools.length > 0) {
    findings.push({ severity: 'error', check: 'contamination', detail: `${where}: ${capture.connectorTools.length} environment tools (${capture.connectorTools[0]}…) — run \`bun run clean\`` })
  }
  return findings
}

async function main(): Promise<void> {
  const outDir = process.argv[2] ?? settings.sdkTree
  const findings: Finding[] = []

  // 1. Manifest parses (readManifest refuses invalid manifests — surface that as a finding, not a crash).
  let manifest: Map<string, RunRecord>
  try {
    manifest = await readManifest(outDir)
  } catch (error) {
    findings.push({ severity: 'error', check: 'manifest', detail: error instanceof Error ? error.message : String(error) })
    report(findings, 0)
    return
  }

  const disk = await loadDisk(outDir, null)
  const excludedDisk = await loadDisk(outDir, EXCLUDED_SUBDIR)

  // 2. Per-file integrity, both trees.
  for (const capture of [...disk, ...excludedDisk]) findings.push(...checkCapture(capture))

  // 3. Manifest <-> disk agreement.
  const diskByKey = new Map(disk.map(capture => [runKey({ cliVersion: capture.version, requestedModel: capture.model }), capture]))
  for (const [key, run] of manifest) {
    if (run.outputPath === null) continue
    const file = Bun.file(join(outDir, run.outputPath))
    if (!(await file.exists())) {
      findings.push({ severity: 'error', check: 'missing-file', detail: `manifest ${key} -> ${run.outputPath}, which does not exist` })
      continue
    }
    const onDisk = run.status === 'captured' ? diskByKey.get(key) : null
    if (onDisk && run.status === 'captured') {
      if (run.promptSha256 !== onDisk.record.promptSha256) {
        findings.push({ severity: 'error', check: 'manifest-drift', detail: `${key}: manifest promptSha ${run.promptSha256?.slice(0, 8)}… != file ${onDisk.record.promptSha256?.slice(0, 8)}… (a concurrent write clobbered one side)` })
      } else if (run.toolsSha256 !== onDisk.record.toolsSha256 || run.toolCount !== onDisk.record.toolCount) {
        findings.push({ severity: 'error', check: 'manifest-drift', detail: `${key}: manifest tool fields disagree with frontmatter` })
      }
    }
  }
  for (const [key, capture] of diskByKey) {
    const run = manifest.get(key)
    if (run === undefined) {
      findings.push({ severity: 'warn', check: 'orphan', detail: `${capture.relPath} exists on disk but the manifest has no record of the run` })
    } else if (run.status === 'excluded') {
      findings.push({ severity: 'error', check: 'manifest-drift', detail: `${key}: manifest says excluded, but a capture exists at ${capture.relPath}` })
    }
  }

  // 4. Stale evidence: an _excluded file whose run has since been captured is no longer evidence of
  // anything current — the reader who finds it first draws the wrong conclusion.
  for (const evidence of excludedDisk) {
    const successor = manifest.get(runKey({ cliVersion: evidence.version, requestedModel: evidence.model }))
    if (successor?.status === 'captured') {
      findings.push({ severity: 'warn', check: 'stale-evidence', detail: `${evidence.relPath}: run has since been captured (${successor.outputPath}) — evidence file is stale` })
    }
  }

  // 5. Coverage: sidecars and version-row completeness.
  const noSidecar = disk.filter(capture => !capture.hasSidecar)
  if (noSidecar.length > 0) {
    findings.push({ severity: 'warn', check: 'sidecar-coverage', detail: `${noSidecar.length} captures lack .tools.json (re-capture with --force --keep-tools): ${noSidecar.slice(0, 5).map(capture => capture.relPath).join(', ')}${noSidecar.length > 5 ? ', …' : ''}` })
  }
  const models = [...new Set(disk.map(capture => capture.model))].sort()
  const versions = [...new Set(disk.map(capture => capture.version))].sort(compareVersions)
  for (const version of versions) {
    const present = new Set(disk.filter(capture => capture.version === version).map(capture => capture.model))
    const missing = models.filter(model => !present.has(model))
    if (missing.length > 0 && missing.length < models.length) {
      findings.push({ severity: 'warn', check: 'incomplete-version', detail: `${version}: missing ${missing.join(', ')}` })
    }
  }

  // 6. Entrypoint uniformity — prompts from different entrypoints are not comparable.
  const entrypoints = new Map<string, number>()
  for (const capture of disk) {
    const entrypoint = capture.record.ccEntrypoint ?? 'unknown'
    entrypoints.set(entrypoint, (entrypoints.get(entrypoint) ?? 0) + 1)
  }
  if (entrypoints.size > 1) {
    const summary = [...entrypoints.entries()].map(([name, count]) => `${name}:${count}`).join(', ')
    findings.push({ severity: 'warn', check: 'entrypoints', detail: `corpus spans ${entrypoints.size} entrypoints (${summary}) — 'unknown' is expected for pre-billing-header CLIs; do not diff across them` })
  }

  report(findings, disk.length + excludedDisk.length)
}

function report(findings: Finding[], filesChecked: number): void {
  const errors = findings.filter(finding => finding.severity === 'error')
  const warnings = findings.filter(finding => finding.severity === 'warn')
  for (const finding of errors) console.log(`ERROR ${finding.check}: ${finding.detail}`)
  for (const finding of warnings) console.log(`warn  ${finding.check}: ${finding.detail}`)
  console.log(`\ndoctor: ${filesChecked} captures checked — ${errors.length} errors, ${warnings.length} warnings`)
  if (errors.length > 0) process.exit(1)
}

if (import.meta.main) await main()
