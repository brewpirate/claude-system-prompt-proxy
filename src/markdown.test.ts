// The capture file is the deliverable, so its two guarantees are pinned here: the prompt survives byte
// for byte (a prompt full of `---` fences and trailing whitespace included), and the frontmatter reads
// back as the same record that was written.

import { describe, expect, test } from 'bun:test'
import { parseCapture, renderCapture, sha256 } from './markdown.ts'
import type { RunRecord } from './record.ts'

const CAPTURED: RunRecord = {
  status: 'captured',
  captureDate: '2026-08-10T17:13:29.087Z',
  cliVersion: '2.1.223',
  requestedModel: 'claude-opus-4-5',
  modelId: 'claude-opus-4-5',
  servedModel: 'claude-opus-4-5-20251101',
  ccVersion: '2.1.223.d54',
  ccEntrypoint: 'sdk-cli',
  ccAttestation: true,
  ccWorkload: null,
  promptBytes: 23,
  // Array and boolean values exercise the frontmatter's JSON-literal rendering path.
  systemBlockBytes: [61, 12345, 682],
  toolsSha256: sha256('[]'),
  toolCount: 18,
  promptSha256: sha256('You are a Claude agent.'),
  upstreamStatus: 200,
  exclusionReason: null,
  exclusionDetail: null,
  outputPath: '2.1.223/claude-opus-4-5.md',
}

/** A prompt that would break naive frontmatter parsing or naive newline handling. */
const AWKWARD_PROMPT = '---\nnot: frontmatter\n---\n\n# Section\n"quoted" and \\escaped\n\ttrailing tab\t'

describe('capture files', () => {
  test('round-trips a prompt byte for byte', () => {
    const { promptText } = parseCapture(renderCapture(CAPTURED, 'You are a Claude agent.'))
    expect(promptText).toBe('You are a Claude agent.')
  })

  test('keeps every frontmatter field except the path the file already states', () => {
    const { record } = parseCapture(renderCapture(CAPTURED, 'prompt'))
    const { outputPath, ...expected } = CAPTURED
    expect(record).toEqual(expected)
  })

  test('does not let a prompt containing --- fences confuse the frontmatter', () => {
    const { record, promptText } = parseCapture(renderCapture(CAPTURED, AWKWARD_PROMPT))
    expect(promptText).toBe(AWKWARD_PROMPT)
    expect(record.cliVersion).toBe('2.1.223')
  })

  test('adds no trailing newline, so prompt_sha256 verifies against the file body', () => {
    const rendered = renderCapture(CAPTURED, 'You are a Claude agent.')
    expect(rendered.endsWith('You are a Claude agent.')).toBe(true)
    expect(sha256(parseCapture(rendered).promptText)).toBe(sha256('You are a Claude agent.'))
  })

  test('a captured prompt containing the excluded-file marker survives byte for byte', () => {
    const tricky = 'before\n<!-- prompt-below -->\n\nafter'
    expect(parseCapture(renderCapture(CAPTURED, tricky)).promptText).toBe(tricky)
  })

  test('separates an exclusion warning from the prompt it is warning about', () => {
    const excluded: RunRecord = {
      ...CAPTURED,
      status: 'excluded',
      servedModel: null,
      upstreamStatus: 404,
      exclusionReason: 'model-unavailable',
      // Quotes and a newline in the detail must not break the YAML.
      exclusionDetail: 'API answered 404: model: "x"\nsecond line',
    }
    const rendered = renderCapture(excluded, AWKWARD_PROMPT)
    expect(rendered).toContain('EXCLUDED — not a valid capture of `claude-opus-4-5`')

    const parsed = parseCapture(rendered)
    expect(parsed.promptText).toBe(AWKWARD_PROMPT)
    expect(parsed.record.exclusionDetail).toBe('API answered 404: model: "x"\nsecond line')
    expect(parsed.record.exclusionReason).toBe('model-unavailable')
  })

  test('rejects a file that is not a capture', () => {
    expect(() => parseCapture('just a prompt, no frontmatter')).toThrow('no frontmatter fence')
    expect(() => parseCapture('---\nstatus: "captured"\n')).toThrow('not terminated')
  })
})
