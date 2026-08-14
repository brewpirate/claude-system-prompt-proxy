#!/usr/bin/env bun
// Entry point: expand the version selection, run every (version × model) pair, and keep the manifest
// truthful as it goes.

import { settings } from './settings.ts'
import { mkdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { captureOne } from './capture.ts'
import { parseOptions, versionSelection, type Options } from './config.ts'
import { initRunLog, logLine } from './log.ts'
import { readManifest, writeManifest } from './manifest.ts'
import { runKey, type RunRecord } from './record.ts'
import { ensureCli, readCliVersion, removeInstall, selectVersions, type ResolvedCli } from './versions.ts'

const INSTALL_ROOT = settings.installRoot

function log(message: string): void {
  process.stderr.write(`${message}\n`)
  logLine(message)
}

/** Runs for one CLI version. Persists each record as it lands: a sweep is interrupted far more often
 * than it completes, and a lost record turns a real capture into an orphan .md the next run re-buys. */
async function captureVersion(params: {
  cli: ResolvedCli
  options: Options
  manifest: Map<string, RunRecord>
  outDir: string
}): Promise<RunRecord[]> {
  const { cli, options, manifest, outDir } = params
  const attempted: RunRecord[] = []

  for (const model of options.models) {
    const previous = manifest.get(runKey({ cliVersion: cli.version, requestedModel: model }))
    // Re-running an exclusion is worth it (a model can become available; the network can come back), but
    // re-running a successful capture just burns quota for a byte-identical file.
    if (previous?.status === 'captured' && !options.force) {
      log(`  ${model}: skipped (already captured — use --force to redo)`)
      continue
    }

    const startedAt = Date.now()
    const result = await captureOne({ binPath: cli.binPath, cliVersion: cli.version, model, options })
    // Wall time on every line, debug or not: "where did the sweep's hour go" should never need a rerun.
    log(`  ${model}: ${result.summary} (${((Date.now() - startedAt) / 1000).toFixed(1)}s)`)
    manifest.set(runKey(result.record), result.record)
    await writeManifest(outDir, manifest)
    attempted.push(result.record)
  }
  return attempted
}

async function main(): Promise<number> {
  const options = parseOptions(process.argv.slice(2))
  const outDir = resolve(options.outDir)
  await mkdir(outDir, { recursive: true })
  initRunLog(join(outDir, 'capture.log'), process.argv.slice(2))

  const manifest = await readManifest(outDir)
  const selection = versionSelection(options)
  const versions = await selectVersions(selection)

  log(
    selection.kind === 'installed'
      ? 'capture: using the claude on PATH'
      : `capture: ${versions.length} version(s) × ${options.models.length} model(s) -> ${outDir}`,
  )

  const attempted: RunRecord[] = []

  if (selection.kind === 'installed') {
    const version = await readCliVersion('claude')
    log(`capture: ${version} (installed)`)
    const cli: ResolvedCli = { version, binPath: 'claude', installDir: null }
    attempted.push(...(await captureVersion({ cli, options, manifest, outDir })))
  } else {
    for (const version of versions) {
      log(`capture: ${version}`)
      let cli: ResolvedCli
      try {
        const installStart = Date.now()
        cli = await ensureCli(version, INSTALL_ROOT)
        if (options.debug) log(`  [debug] install/reuse ${version}: ${((Date.now() - installStart) / 1000).toFixed(1)}s`)
      } catch (error) {
        // One unpublished or broken version must not end a sweep of ninety.
        log(`  install failed — skipping (${error instanceof Error ? error.message : String(error)})`)
        continue
      }
      try {
        attempted.push(...(await captureVersion({ cli, options, manifest, outDir })))
      } finally {
        if (!options.keepInstalls) await removeInstall(cli)
      }
    }
  }

  const captured = attempted.filter(record => record.status === 'captured')
  log('')
  log(`capture: ${captured.length} captured, ${attempted.length - captured.length} excluded`)
  for (const record of attempted.filter(run => run.status === 'excluded')) {
    log(`  ${record.cliVersion} ${record.requestedModel}: ${record.exclusionReason} — ${record.exclusionDetail}`)
  }

  // Prompts composed at different entrypoints are not comparable, whatever their byte counts suggest, so
  // say so up front rather than letting a diff imply a change that is really an entrypoint difference.
  const entrypoints = new Set(captured.map(record => record.ccEntrypoint ?? 'unknown'))
  if (entrypoints.size > 1) {
    log(`capture: WARNING — captures span multiple entrypoints (${[...entrypoints].join(', ')}); do not diff across them`)
  }

  // Every attempt failing this way is the signature of a plumbing fault (the CLI never routed through the
  // proxy), not of a real finding about the models.
  const allUnrouted = attempted.length > 0 && attempted.every(record => record.exclusionReason === 'no-prompt-captured')
  return allUnrouted ? 1 : 0
}

main()
  .then(code => process.exit(code))
  .catch((error: unknown) => {
    log(`capture: ${error instanceof Error ? error.message : String(error)}`)
    process.exit(2)
  })
