// The fragment layer's failure mode is not a crash — it is a plausible number. A parser that keeps
// frontmatter, a category that silently falls through to `other`, or a matcher that accepts anything
// would all still produce a verdict table, and the table would be wrong in the direction that flatters
// whichever corpus we happen to be arguing for. Those are the cases pinned here.
//
// Not covered: the SQL joins in `validate.ts`, which run against the real corpus where a broken join
// shows up as a verdict count that disagrees with the capture tree.

import { describe, expect, test } from 'bun:test'
import { categoryOf, hasLogic, parseFragment } from './fragments.ts'
import { templateMatcher, verdictOf } from './validate.ts'

describe('categoryOf', () => {
  test('prefers the longest matching prefix', () => {
    // Both prefixes start with `system`; picking the first match makes every reminder a system-prompt,
    // which would silently move 81 strings at 2.1.223 into the category the verdict table reports on.
    expect(categoryOf('system-reminder-memory-file-contents.md')).toBe('system-reminder')
    expect(categoryOf('system-prompt-harness-instructions.md')).toBe('system-prompt')
  })

  test('labels the known families and falls back to other', () => {
    expect(categoryOf('agent-prompt-explore.md')).toBe('agent')
    expect(categoryOf('tool-description-bash.md')).toBe('tool')
    expect(categoryOf('skill-model-migration-guide.md')).toBe('skill')
    expect(categoryOf('data-claude-model-catalog.md')).toBe('data')
    expect(categoryOf('README.md')).toBe('other')
  })
})

describe('hasLogic', () => {
  // The distinction the whole "cannot be assembled" claim rests on: a hole you fill versus an expression
  // you evaluate. Counting a plain variable as logic would inflate the claim; missing a call would
  // deflate it.
  test('separates a plain interpolation from an expression', () => {
    expect(hasLogic('memory lives at `${MEMORY_DIR}`')).toBe(false)
    expect(hasLogic('${OUTPUT_STYLE_CONFIG!==null?"a":"b"}')).toBe(true)
    expect(hasLogic('${SYSTEM_REMINDER_TAG_GUIDANCE_FN(TOOL_CONTEXT,"lean")}')).toBe(true)
    expect(hasLogic('${A&&B}')).toBe(true)
  })

  test('ignores expression-looking punctuation outside an interpolation', () => {
    expect(hasLogic('Ask (politely) whether x === y before proceeding.')).toBe(false)
  })
})

describe('parseFragment', () => {
  const raw = [
    '<!--',
    'name: "System Prompt: Harness instructions"',
    'description: "core harness instructions"',
    'ccVersion: "2.1.216"',
    'variables:',
    '  - "SECURITY_NOTE"',
    '-->',
    '',
    '# Harness',
    ' - Reference code as `file_path:line_number`.',
    ' - ${SECURITY_NOTE}',
    '',
    '',
  ].join('\n')

  test('strips frontmatter, so commentary never counts as prompt text', () => {
    const fragment = parseFragment('system-prompt-harness-instructions.md', raw)
    expect(fragment.body.startsWith('# Harness')).toBe(true)
    expect(fragment.body).not.toContain('description:')
    // A retained header would match nothing on the wire and would report as an unobserved claim.
    expect(fragment.lines.map(line => line.text.trim())).toEqual([
      '# Harness',
      '- Reference code as `file_path:line_number`.',
      '- ${SECURITY_NOTE}',
    ])
  })

  test('reads the declared version and both quoting styles', () => {
    expect(parseFragment('a.md', raw).declaredVersion).toBe('2.1.216')
    expect(parseFragment('a.md', '<!--\nccVersion: 2.0.14\n-->\nbody').declaredVersion).toBe('2.0.14')
    expect(parseFragment('a.md', "<!--\nccVersion: '2.1.9'\n-->\nbody").declaredVersion).toBe('2.1.9')
  })

  test('drops the trailing newline a file adds, so body_sha is the string not the file', () => {
    expect(parseFragment('a.md', '<!--\n-->\nbody\n\n').body).toBe('body')
    expect(parseFragment('a.md', '<!--\n-->\nbody').bodySha).toBe(parseFragment('a.md', '<!--\n-->\nbody\n').bodySha)
  })

  test('survives a file with no frontmatter at all', () => {
    const fragment = parseFragment('a.md', 'bare body')
    expect(fragment.body).toBe('bare body')
    expect(fragment.declaredVersion).toBeNull()
  })
})

describe('templateMatcher', () => {
  test('matches a rendered line by its literal spans', () => {
    const matcher = templateMatcher('You have a persistent memory at `${MEMORY_DIR}` — write to it directly.')
    expect(matcher).not.toBeNull()
    expect(matcher?.test('You have a persistent memory at `/tmp/x/memory/` — write to it directly.')).toBe(true)
  })

  test('does not match a line that only shares the prefix', () => {
    const matcher = templateMatcher('You have a persistent memory at `${MEMORY_DIR}` — write to it directly.')
    expect(matcher?.test('You have a persistent memory at `/tmp/x/memory/`.')).toBe(false)
  })

  // A bare interpolation constrains nothing. Treating it as a matcher would let one such line "confirm"
  // any wire line at all, and every fragment containing one would come back confirmed for free.
  test('refuses a line that is nothing but an interpolation', () => {
    expect(templateMatcher('${SECURITY_NOTE}')).toBeNull()
    expect(templateMatcher('  ${A} ${B}  ')).toBeNull()
  })

  // The bug this pins: `${SECURITY_POLICY}.` reduces to the literal "." and matched every sentence in
  // every prompt, silently "explaining" 137 wire lines that no published string contains.
  test('refuses a template whose literal spans carry no substance', () => {
    expect(templateMatcher('${SECURITY_POLICY}.')).toBeNull()
    expect(templateMatcher('${A}: ${B}')).toBeNull()
    expect(templateMatcher('cwd is ${DIR}')).toBeNull()
  })

  test('escapes regex metacharacters in the literal spans', () => {
    const matcher = templateMatcher('Reference code as `file_path:line_number` (${TOOL}).')
    expect(matcher?.test('Reference code as `file_path:line_number` (Read).')).toBe(true)
    expect(matcher?.test('Reference code as XfileXpathXlineXnumberX (Read).')).toBe(false)
  })
})

describe('verdictOf', () => {
  test('distinguishes no claim from a claim the wire refused', () => {
    // The difference that keeps the corpus honest: a pure-interpolation string is not evidence of a
    // missing capture, and counting it as `unobserved` would manufacture sweep gaps that do not exist.
    expect(verdictOf({ matched: 0, judgeable: 0 })).toBe('unjudgeable')
    expect(verdictOf({ matched: 0, judgeable: 3 })).toBe('unobserved')
  })

  test('confirms only when every judgeable line was observed', () => {
    expect(verdictOf({ matched: 3, judgeable: 3 })).toBe('confirmed')
    expect(verdictOf({ matched: 2, judgeable: 3 })).toBe('partial')
  })
})
