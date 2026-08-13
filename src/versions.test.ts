// Version ordering and sweep selection. A lexical sort puts 1.0.6 above 1.0.20, which would silently
// reorder a sweep and mislabel which CLI introduced a change.

import { describe, expect, test } from 'bun:test'
import { compareVersions, strideVersions } from './versions.ts'

const PUBLISHED = ['1.0.0', '1.0.6', '1.0.20', '1.0.128', '2.0.0', '2.1.64', '2.1.223']

describe('compareVersions', () => {
  test('orders by numeric segment, not lexically', () => {
    expect([...PUBLISHED].reverse().sort(compareVersions)).toEqual(PUBLISHED)
    expect(compareVersions('1.0.20', '1.0.6')).toBeGreaterThan(0)
  })

  test('treats an equal version as equal', () => {
    expect(compareVersions('2.1.223', '2.1.223')).toBe(0)
  })

  test('orders build tails after the plain version', () => {
    expect(compareVersions('2.1.223', '2.1.223.ef5')).toBeLessThan(0)
  })

  test('ranks a minor bump above a large patch on the previous minor', () => {
    // The corpus's real versions only ever have minor 0 or 1, so a fixture drawn from them is blind
    // to broken minor ordering (found by mutation-testing the corpus layer's equivalent test: a
    // weight mutation survived 13 green tests). Pin the contract with values the corpus lacks.
    expect(compareVersions('2.1.500', '2.2.0')).toBeLessThan(0)
    expect(compareVersions('3.0.0', '2.999.999')).toBeGreaterThan(0)
  })
})

describe('strideVersions', () => {
  test('takes every nth version and always includes the newest', () => {
    expect(strideVersions(PUBLISHED, 3, '1.0.0')).toEqual(['1.0.0', '1.0.128', '2.1.223'])
  })

  test('does not duplicate the newest when the stride already lands on it', () => {
    expect(strideVersions(PUBLISHED, 2, '1.0.0')).toEqual(['1.0.0', '1.0.20', '2.0.0', '2.1.223'])
  })

  test('applies the floor before striding, so the floor decides what is walked', () => {
    expect(strideVersions(PUBLISHED, 2, '2.0.0')).toEqual(['2.0.0', '2.1.223'])
  })

  test('sorts unordered input before selecting', () => {
    expect(strideVersions(['2.1.223', '1.0.6', '1.0.20'], 2, '1.0.0')).toEqual(['1.0.6', '2.1.223'])
  })

  test('refuses a floor that excludes everything rather than sweeping nothing', () => {
    expect(() => strideVersions(PUBLISHED, 2, '9.0.0')).toThrow('at or above 9.0.0')
  })
})
