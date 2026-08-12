// The line-diff and hunk-collapse semantics diff.ts renders. The contracts worth pinning: the diff is
// minimal-ish (common lines are never reported as changes), order is preserved, and hunk collapsing
// keeps exactly the context requested without swallowing changes.

import { describe, expect, test } from 'bun:test'
import { diffLines, hunksOf, type DiffOp } from './diff.ts'

const render = (ops: DiffOp[]) => ops.map(op => `${op.kind}${op.text}`).join('|')

describe('diffLines', () => {
  test('identical inputs produce only context', () => {
    const ops = diffLines(['a', 'b'], ['a', 'b'])
    expect(ops.every(op => op.kind === ' ')).toBe(true)
  })

  test('reports an insertion without disturbing surrounding context', () => {
    expect(render(diffLines(['a', 'c'], ['a', 'b', 'c']))).toBe(' a|+b| c')
  })

  test('reports a deletion and a replacement as -/+ pairs', () => {
    expect(render(diffLines(['a', 'old', 'z'], ['a', 'new', 'z']))).toBe(' a|-old|+new| z')
    expect(render(diffLines(['a', 'gone'], ['a']))).toBe(' a|-gone')
  })

  test('a moved line is a remove and an add, never silently matched out of order', () => {
    const ops = diffLines(['x', 'y'], ['y', 'x'])
    const changed = ops.filter(op => op.kind !== ' ')
    expect(changed.length).toBe(2)
  })

  test('handles empty sides', () => {
    expect(render(diffLines([], ['a']))).toBe('+a')
    expect(render(diffLines(['a'], []))).toBe('-a')
    expect(diffLines([], [])).toEqual([])
  })
})

describe('hunksOf', () => {
  const ops = diffLines(
    ['1', '2', '3', '4', '5', '6', '7', '8', '9'],
    ['1', '2', '3', 'X', '5', '6', '7', '8', 'Y'],
  )

  test('collapses far-apart changes into separate hunks with an ellipsis between', () => {
    const lines = hunksOf(ops, 1)
    expect(lines).toEqual(['  3', '- 4', '+ X', '  5', '  …', '  8', '- 9', '+ Y'])
  })

  test('wider context merges adjacent hunks into one, with no ellipsis left', () => {
    const lines = hunksOf(ops, 3)
    expect(lines.filter(line => line === '  …').length).toBe(0)
    expect(lines.filter(line => line.startsWith('-')).length).toBe(2)
  })

  test('a fully-unchanged section renders no hunks at all', () => {
    expect(hunksOf(diffLines(['a', 'b'], ['a', 'b']), 2)).toEqual([])
  })
})
