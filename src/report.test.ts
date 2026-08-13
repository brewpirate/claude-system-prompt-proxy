// The normalizer is what makes report's sha column mean "the prompt changed" instead of "the capture
// happened on a different day or in a different container". Both stripped lines are measured
// confounds; a real content edit must still change the hash.

import { describe, expect, test } from 'bun:test'
import { sha256 } from './markdown.ts'
import { normalizePrompt } from './report.ts'

const PROMPT = [
  'You are Claude Code.',
  '<env>',
  'Platform: linux',
  'OS Version: Linux 6.12.76-linuxkit',
  "Today's date: 2026-08-12",
  '</env>',
  '# Doing tasks',
  'Do them well.',
].join('\n')

describe('normalizePrompt', () => {
  test('capture-day and kernel differences hash identically', () => {
    const otherDayOtherHost = PROMPT.replace('6.12.76-linuxkit', '6.12.86+deb13-amd64').replace(
      '2026-08-12',
      '2026-08-13',
    )
    expect(sha256(normalizePrompt(PROMPT))).toBe(sha256(normalizePrompt(otherDayOtherHost)))
  })

  test('handles the env-list dashed form of the kernel line', () => {
    const dashed = PROMPT.replace('OS Version:', ' - OS Version:')
    expect(normalizePrompt(dashed)).toContain('OS Version: <normalized>')
  })

  test('a real content change still changes the hash', () => {
    const edited = PROMPT.replace('Do them well.', 'Do them badly.')
    expect(sha256(normalizePrompt(PROMPT))).not.toBe(sha256(normalizePrompt(edited)))
  })

  test('dates outside the Today\'s-date line are untouched', () => {
    const withDate = `${PROMPT}\nReleased on 2026-08-12 per the changelog.`
    expect(normalizePrompt(withDate)).toContain('Released on 2026-08-12')
  })
})
