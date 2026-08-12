// Markdown serialisation. A capture is a self-describing artifact: the frontmatter carries the
// attribution (when, which CLI, which model, which entrypoint) so a prompt file can never be compared
// against another without its provenance travelling with it.

import { createHash } from 'node:crypto'
import { z } from 'zod'
import { RunRecord } from './record.ts'

const FRONTMATTER_FENCE = '---'

// Emitted on excluded files only, between the human-readable warning and the prompt body, so the two
// can be separated again without pattern-matching on the warning's prose.
const PROMPT_MARKER = '<!-- prompt-below -->'

/**
 * Frontmatter uses snake_case (conventional for YAML) while the record is camelCase, so the mapping is
 * written out once here and reused for reading captures back.
 */
const FRONTMATTER_KEY_BY_FIELD = {
  status: 'status',
  captureDate: 'capture_date',
  cliVersion: 'cli_version',
  requestedModel: 'requested_model',
  modelId: 'model_id',
  servedModel: 'served_model',
  ccVersion: 'cc_version',
  ccEntrypoint: 'cc_entrypoint',
  promptBytes: 'prompt_bytes',
  systemBlockBytes: 'system_block_bytes',
  toolsSha256: 'tools_sha256',
  toolCount: 'tool_count',
  ccAttestation: 'cc_attestation',
  ccWorkload: 'cc_workload',
  promptSha256: 'prompt_sha256',
  upstreamStatus: 'upstream_status',
  exclusionReason: 'exclusion_reason',
  exclusionDetail: 'exclusion_detail',
  outputPath: 'output_path',
} as const satisfies Record<keyof RunRecord, string>

export function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/**
 * Render a capture file. `outputPath` is omitted from the frontmatter: the file's own location already
 * states it, and duplicating it invites the two disagreeing after a move.
 */
export function renderCapture(record: RunRecord, promptText: string): string {
  const lines = [FRONTMATTER_FENCE]
  for (const [field, key] of Object.entries(FRONTMATTER_KEY_BY_FIELD)) {
    if (field === 'outputPath') continue
    const value = record[field as keyof RunRecord]
    // JSON's string escapes are a strict subset of YAML's double-quoted ones, so this is YAML-safe for
    // API error messages containing quotes or newlines.
    lines.push(`${key}: ${value === null ? 'null' : typeof value === 'number' ? value : JSON.stringify(value)}`)
  }
  // Trailing '' pairs close the fence line and then leave one blank line before what follows.
  lines.push(FRONTMATTER_FENCE, '', '')

  if (record.status === 'excluded') {
    lines.push(
      `> **EXCLUDED — not a valid capture of \`${record.requestedModel}\`.**`,
      `> Reason: \`${record.exclusionReason}\`${record.exclusionDetail ? ` — ${record.exclusionDetail}` : ''}`,
      '>',
      '> The CLI composed and sent this prompt, but the run did not prove it belongs to the requested',
      '> model. Kept as evidence only. Do not include it in any comparison.',
      '',
      PROMPT_MARKER,
      '',
      '',
    )
  }

  // The body is the prompt byte for byte — no trailing newline is added, so `prompt_sha256` stays
  // verifiable against the file. Prompts routinely contain their own `---` lines, so the body is never
  // re-fenced; frontmatter is delimited by the two fences at the head of the file and nothing else.
  return `${lines.join('\n')}${promptText}`
}

const CaptureFile = z.strictObject({ record: RunRecord.omit({ outputPath: true }), promptText: z.string() })
export type CaptureFile = z.infer<typeof CaptureFile>

/**
 * Read a capture back into a validated record. Exists so the writer's output is checkable and so
 * downstream comparison never has to hand-parse frontmatter.
 */
export function parseCapture(fileText: string): CaptureFile {
  if (!fileText.startsWith(`${FRONTMATTER_FENCE}\n`)) throw new Error('capture file has no frontmatter fence')
  const closingFence = fileText.indexOf(`\n${FRONTMATTER_FENCE}\n`, FRONTMATTER_FENCE.length)
  if (closingFence === -1) throw new Error('capture frontmatter is not terminated')

  const fieldByKey = Object.fromEntries(
    Object.entries(FRONTMATTER_KEY_BY_FIELD).map(([field, key]) => [key, field]),
  )
  // `outputPath` is intentionally absent from the frontmatter, so nothing seeds it here.
  const raw: Record<string, unknown> = {}
  for (const line of fileText.slice(FRONTMATTER_FENCE.length + 1, closingFence).split('\n')) {
    const separator = line.indexOf(': ')
    if (separator === -1) continue
    const field = fieldByKey[line.slice(0, separator)]
    if (field === undefined) continue
    const literal = line.slice(separator + 2)
    raw[field] = literal === 'null' ? null : JSON.parse(literal)
  }

  const body = fileText.slice(closingFence + FRONTMATTER_FENCE.length + 2)
  const record = RunRecord.omit({ outputPath: true }).parse(raw)
  // The marker exists only on excluded files; searching a captured body for it would let a prompt that
  // happens to contain the marker string truncate itself.
  const marker = record.status === 'excluded' ? body.indexOf(`${PROMPT_MARKER}\n\n`) : -1
  const promptStart = marker === -1 ? 1 : marker + PROMPT_MARKER.length + 2
  return { record, promptText: body.slice(promptStart) }
}
