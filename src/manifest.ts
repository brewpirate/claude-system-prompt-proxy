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

export async function writeManifest(outDir: string, runs: Map<string, RunRecord>): Promise<void> {
  const sorted = [...runs.values()].sort(
    (left, right) =>
      left.cliVersion.localeCompare(right.cliVersion) || left.requestedModel.localeCompare(right.requestedModel),
  )
  const manifest: Manifest = { schema: 1, updated: new Date().toISOString(), runs: sorted }
  await Bun.write(join(outDir, MANIFEST_FILENAME), `${JSON.stringify(manifest, null, 2)}\n`)
}
