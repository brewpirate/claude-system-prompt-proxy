// The merge-on-write contract. The failure it pins actually happened: a long backfill sweep wrote its
// startup snapshot back over the manifest and erased 12 records a concurrent run had just healed.

import { describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readManifest, writeManifest, preferRecord } from './manifest.ts'
import { runKey, type RunRecord } from './record.ts'

function record(overrides: Partial<RunRecord>): RunRecord {
  return {
    status: 'captured',
    captureDate: '2026-08-12T12:00:00.000Z',
    cliVersion: '2.1.96',
    requestedModel: 'claude-sonnet-5',
    modelId: 'claude-sonnet-5',
    servedModel: 'claude-sonnet-5',
    ccVersion: null,
    ccEntrypoint: 'sdk-cli',
    promptBytes: 100,
    promptSha256: 'a'.repeat(64),
    systemBlockBytes: null,
    toolsSha256: null,
    toolCount: null,
    ccAttestation: null,
    ccWorkload: null,
    upstreamStatus: 200,
    exclusionReason: null,
    exclusionDetail: null,
    outputPath: '2.1.96/claude-sonnet-5.md',
    ...overrides,
  }
}

const excluded = (captureDate: string) =>
  record({
    status: 'excluded',
    captureDate,
    servedModel: null,
    promptBytes: 0,
    promptSha256: null,
    upstreamStatus: 529,
    exclusionReason: 'upstream-error',
    exclusionDetail: 'API answered 529: Overloaded',
    outputPath: null,
  })

describe('preferRecord', () => {
  test('the fresher record wins regardless of status', () => {
    const oldCapture = record({ captureDate: '2026-08-12T10:00:00.000Z' })
    const newExclusion = excluded('2026-08-12T11:00:00.000Z')
    expect(preferRecord(oldCapture, newExclusion)).toBe(newExclusion)
    expect(preferRecord(newExclusion, oldCapture)).toBe(newExclusion)
  })

  test('on a timestamp tie, a capture beats an exclusion', () => {
    const capture = record({})
    expect(preferRecord(capture, excluded(capture.captureDate))).toBe(capture)
    expect(preferRecord(excluded(capture.captureDate), capture)).toBe(capture)
  })
})

describe('writeManifest merging', () => {
  test('a stale snapshot cannot erase a fresher record another process wrote', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'manifest-merge-'))
    try {
      // Process B healed the run to captured at 12:00 and wrote it.
      const healed = record({ captureDate: '2026-08-12T12:00:00.000Z' })
      await writeManifest(dir, new Map([[runKey(healed), healed]]))

      // Process A finishes later but writes a snapshot whose record for the same run is OLDER.
      const stale = excluded('2026-08-12T01:00:00.000Z')
      await writeManifest(dir, new Map([[runKey(stale), stale]]))

      const merged = await readManifest(dir)
      expect(merged.get(runKey(healed))?.status).toBe('captured')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('runs known only to the on-disk manifest survive a write that does not mention them', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'manifest-merge-'))
    try {
      const existing = record({})
      await writeManifest(dir, new Map([[runKey(existing), existing]]))

      const other = record({ requestedModel: 'claude-opus-5', outputPath: '2.1.96/claude-opus-5.md' })
      await writeManifest(dir, new Map([[runKey(other), other]]))

      const merged = await readManifest(dir)
      expect(merged.size).toBe(2)
      expect(merged.get(runKey(existing))).toBeDefined()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
