// The manifest — every run this tool has ever performed against an output directory, including the ones
// that produced no file. It is what makes a sweep resumable and what makes an absent capture readable as
// "excluded, for this reason" instead of "missing, cause unknown".

import { z } from 'zod'
import { join } from 'node:path'
import { RunRecord, runKey } from './record.ts'

export const MANIFEST_FILENAME = 'manifest.json'

const Manifest = z.strictObject({
  schema: z.literal(1),
  updated: z.iso.datetime(),
  runs: z.array(RunRecord),
})
export type Manifest = z.infer<typeof Manifest>

export async function readManifest(outDir: string): Promise<Map<string, RunRecord>> {
  const file = Bun.file(join(outDir, MANIFEST_FILENAME))
  if (!(await file.exists())) return new Map()

  const parsed = Manifest.safeParse(await file.json())
  if (!parsed.success) {
    // Refusing here is deliberate: silently starting a fresh manifest would discard the record of every
    // prior run, including the exclusions that explain the gaps in the tree.
    throw new Error(
      `${join(outDir, MANIFEST_FILENAME)} is not a valid manifest — move it aside to start fresh.\n${z.prettifyError(parsed.error)}`,
    )
  }
  return new Map(parsed.data.runs.map(run => [runKey(run), run]))
}

/**
 * Of two records for the same run, the one that should survive a merge. Freshest information wins; on a
 * timestamp tie a capture beats an exclusion, because a capture proves the run succeeded while an
 * exclusion only reports one attempt failing.
 */
export function preferRecord(left: RunRecord, right: RunRecord): RunRecord {
  const leftTime = Date.parse(left.captureDate)
  const rightTime = Date.parse(right.captureDate)
  if (leftTime !== rightTime) return leftTime > rightTime ? left : right
  return left.status === 'captured' ? left : right
}

/**
 * Serialise exactly this run set, replacing whatever is on disk. For corpus surgery (clean.ts), where
 * the caller has deliberately edited records in place and the merge's freshness rules would resurrect
 * the stale versions (an edited record keeps its original captureDate, so it always loses a tie).
 * Capture runs MUST use `writeManifest` instead.
 */
export async function writeManifestExact(outDir: string, runs: Map<string, RunRecord>): Promise<void> {
  const sorted = [...runs.values()].sort(
    (left, right) =>
      left.cliVersion.localeCompare(right.cliVersion) || left.requestedModel.localeCompare(right.requestedModel),
  )
  const manifest: Manifest = { schema: 1, updated: new Date().toISOString(), runs: sorted }
  await Bun.write(join(outDir, MANIFEST_FILENAME), `${JSON.stringify(manifest, null, 2)}\n`)
}

export async function writeManifest(outDir: string, runs: Map<string, RunRecord>): Promise<void> {
  // Merge with the manifest as it exists on disk NOW, not as it looked when this process started.
  // Concurrent sweeps against the same output directory are normal (observed: a long backfill wrote its
  // startup snapshot back and erased 12 records another run had just healed); merging per run keyed on
  // freshness makes the write additive instead of last-writer-wins. The read-merge-write window is not
  // atomic, but it shrinks the exposure from an entire sweep's duration to milliseconds.
  let merged: Map<string, RunRecord>
  try {
    merged = await readManifest(outDir)
  } catch {
    // Unreadable on-disk manifest at write time: our snapshot is the only good data left. This is not
    // the read path's refuse-to-guess situation — refusing HERE would throw away the finished runs.
    merged = new Map()
  }
  for (const [key, record] of runs) {
    const existing = merged.get(key)
    merged.set(key, existing === undefined ? record : preferRecord(existing, record))
  }
  await writeManifestExact(outDir, merged)
}
