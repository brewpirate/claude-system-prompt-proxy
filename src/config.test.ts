// Option validation that guards filesystem safety and flag coherence. The version string doubles as a
// directory name that is later deleted recursively, so its charset being closed is load-bearing.

import { describe, expect, test } from 'bun:test'
import { parseOptions } from './config.ts'

describe('parseOptions', () => {
  test('rejects a version whose tail could traverse out of the install root', () => {
    expect(() => parseOptions(['--cli-version', '1.0.0/../../../home'])).toThrow('semver version')
  })

  test('accepts prerelease and build tails', () => {
    expect(parseOptions(['--cli-version', '2.1.223']).versions).toEqual(['2.1.223'])
    expect(parseOptions(['--cli-version', '1.0.0-beta.1']).versions).toEqual(['1.0.0-beta.1'])
  })

  test('rejects --min-version without --stride instead of silently ignoring it', () => {
    expect(() => parseOptions(['--min-version', '2.0.0'])).toThrow('--stride')
    expect(parseOptions(['--stride', '20', '--min-version', '2.0.0']).minVersion).toBe('2.0.0')
  })
})
