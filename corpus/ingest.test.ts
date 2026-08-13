// Ingest is the layer where a quiet bug becomes a false finding rather than an error: every column feeds a
// query that someone will read as evidence. The cases pinned here are the ones whose failure is silent.
//
// Not covered: the SQL itself. That is exercised by `corpus/query.ts` against the real corpus, where a
// broken join shows up immediately as a count that disagrees with a known result.

import { describe, expect, test } from 'bun:test'
import { lineFacts, normalizeLine, sectionPrompt, sectionTools, versionSort } from './ingest.ts'

describe('versionSort', () => {
  // This was a live bug: `MIN(version)` is a text comparison, so `lifespan` reported 2.1.100 as earlier
  // than 2.1.9 and printed the wrong first/last version for every line.
  test('orders numerically, where a text sort does not', () => {
    const versions = ['1.0.0', '1.0.6', '1.0.20', '1.0.128', '2.0.0', '2.1.9', '2.1.100', '2.1.231']
    const shuffled = [...versions].reverse()
    expect(shuffled.sort((a, b) => versionSort(a) - versionSort(b))).toEqual(versions)
    expect(versionSort('2.1.9')).toBeLessThan(versionSort('2.1.229'))
    expect(versionSort('1.0.128')).toBeLessThan(versionSort('2.0.0'))
  })

  // A minor bump must outrank any patch below it, which is the part the weighting exists for. The version
  // list above cannot catch a broken weight because its minors are only 0 and 1 — mutating the minor
  // multiplier to 1 left every assertion above passing.
  test('ranks a minor bump above a large patch on the previous minor', () => {
    expect(versionSort('2.1.500')).toBeLessThan(versionSort('2.2.0'))
    expect(versionSort('1.0.128')).toBeLessThan(versionSort('1.1.0'))
    expect(versionSort('2.0.999')).toBeLessThan(versionSort('2.1.0'))
  })

  test('ignores a prerelease tail rather than throwing on it', () => {
    expect(versionSort('2.1.223-ef5')).toBe(versionSort('2.1.223'))
  })
})

describe('normalizeLine', () => {
  // Three consecutive releases each looked like they "added ten new sections" until paths, model names and
  // dates were masked. The masks are the difference between a content change and machine noise.
  test('masks the volatile values that made identical text look different', () => {
    expect(normalizeLine('cwd: /tmp/system-prompt-capture-workspace')).toBe('cwd: <PATH>')
    expect(normalizeLine('You are powered by claude-opus-5-20260101')).toContain('<MODEL_ID>')
    expect(normalizeLine('/home/daniel/x and /tmp/y')).toBe('<PATH> and <PATH>')
  })

  test('leaves prose untouched, so masking cannot merge unrelated instructions', () => {
    const prose = 'Do not run mkdir or check for its existence.'
    expect(normalizeLine(prose)).toBe(prose)
  })
})

describe('lineFacts', () => {
  test('flags prohibitions across the phrasings the corpus actually uses', () => {
    for (const text of [
      'Do not batch up multiple tasks.',
      "Don't add docstrings to code you didn't change.",
      'You must NEVER generate or guess URLs.',
      'Avoid using emojis in all communication.',
    ]) {
      expect(lineFacts(text).has_prohibition).toBe(1)
    }
    expect(lineFacts('Prefer the dedicated file tools.').has_prohibition).toBe(0)
  })

  // `ends_with_period` is what exposed the two delegation bans as pasted-in hotfixes rather than authored
  // sections, so it has to distinguish punctuation from its absence on real prompt lines.
  test('records terminal punctuation, the authorship tell', () => {
    expect(lineFacts('Report outcomes faithfully.').ends_with_period).toBe(1)
    expect(lineFacts('Do NOT call this proactively').ends_with_period).toBe(0)
  })

  test('separates headings from bullets and fences', () => {
    expect(lineFacts('## Doing tasks')).toMatchObject({ is_heading: 1, heading_depth: 2, is_bullet: 0 })
    expect(lineFacts('- Prefer the dedicated tools')).toMatchObject({ is_heading: 0, is_bullet: 1 })
    expect(lineFacts('```bash')).toMatchObject({ is_code_fence: 1, is_heading: 0 })
  })
})

describe('sectionPrompt', () => {
  const LINES = ['# Harness', '', 'Text output is displayed.', '## Memory', 'You have a memory at X.']

  test('tags each line with the nearest preceding heading', () => {
    expect(sectionPrompt(LINES).map(entry => [entry.section, entry.lineNo])).toEqual([
      ['Harness', 1],
      ['Harness', 3],
      ['Memory', 4],
      ['Memory', 5],
    ])
  })

  // line_no must stay the position in the file, not the position among non-blank lines: it is what makes a
  // capture's lines line up with the file a reader opens, and it feeds relative_pos.
  test('drops blank lines but keeps original line numbers', () => {
    const entries = sectionPrompt(LINES)
    expect(entries).toHaveLength(4)
    expect(entries.map(entry => entry.lineNo)).not.toContain(2)
  })
})

describe('sectionTools', () => {
  const TOOLS = [
    { name: 'Bash', description: 'Runs a command.\n\n- NEVER force push.' },
    { name: 'WaitForMcpServers', description: 'Waits for MCP servers to start.' },
    { name: 'Read', description: 'Reads a file.' },
  ]

  // The whole point of line-splitting: per-model tool variants differ by single lines (Opus 5's Bash is 14
  // lines where its siblings' is 99). One blob per tool would collapse that to sha-inequality, which the
  // sidecar already gives for free, and `absent` over tool lines would answer nothing.
  test('splits descriptions into lines sectioned by tool name', () => {
    const { entries } = sectionTools(TOOLS)
    expect(entries.map(entry => [entry.section, entry.text])).toEqual([
      ['Bash', 'Runs a command.'],
      ['Bash', '- NEVER force push.'],
      ['Read', 'Reads a file.'],
    ])
  })

  // WaitForMcpServers appears in 11 of 4,760 sidecars, ten of them for a single model at scattered
  // versions: an MCP startup race against capture order. Ingested, `absent` and `versions` would report
  // that race as a finding, which is the most expensive failure this corpus can produce.
  test('excludes the nondeterministic tool entirely', () => {
    const { entries, text } = sectionTools(TOOLS)
    expect(entries.some(entry => entry.section === 'WaitForMcpServers')).toBe(false)
    expect(text).not.toContain('MCP servers')
  })

  test('numbers lines across the concatenated document so line_no is unique per capture', () => {
    const { entries, text } = sectionTools(TOOLS)
    expect(entries.map(entry => entry.lineNo)).toEqual([1, 3, 4])
    expect(text.split('\n')).toHaveLength(4)
  })
})
