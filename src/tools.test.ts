// The toolset-diff semantics. The subtle contracts: a rename must not read as death-plus-birth, an
// AMBIGUOUS schema match must not invent a rename, and lifespan revision counts must count transitions,
// not versions.

import { describe, expect, test } from 'bun:test'
import { diffRoster, lifespansOf, type ToolFingerprint, type VersionToolset } from './tools.ts'

let uniqueCounter = 0
function fingerprint(overrides: Partial<ToolFingerprint> = {}): ToolFingerprint {
  uniqueCounter += 1
  return {
    descriptionSha: `desc-${uniqueCounter}`.padEnd(64, '0'),
    schemaSha: `schema-${uniqueCounter}`.padEnd(64, '0'),
    descriptionBytes: 100,
    ...overrides,
  }
}

function toolset(version: string, tools: Record<string, ToolFingerprint>): VersionToolset {
  return { version, tools: new Map(Object.entries(tools)) }
}

describe('diffRoster', () => {
  test('reports additions, removals, and both kinds of revision separately', () => {
    const bash = fingerprint()
    const editBefore = fingerprint()
    const readBefore = fingerprint()
    const previous = toolset('2.1.10', { Bash: bash, Edit: editBefore, Read: readBefore, Grep: fingerprint() })
    const current = toolset('2.1.11', {
      Bash: bash, // untouched
      Edit: { ...editBefore, descriptionSha: 'reworded'.padEnd(64, '0') },
      Read: { ...readBefore, schemaSha: 'newschema'.padEnd(64, '0') },
      WebSearch: fingerprint(), // added
      // Grep removed
    })
    const diff = diffRoster(previous, current)
    expect(diff.added).toEqual(['WebSearch'])
    expect(diff.removed).toEqual(['Grep'])
    expect(diff.redescribed).toEqual(['Edit'])
    expect(diff.reschemad).toEqual(['Read'])
    expect(diff.renamed).toEqual([])
  })

  test('pairs a removal and addition sharing a schema as one rename', () => {
    const schema = 'shared-schema'.padEnd(64, '0')
    const previous = toolset('1.0.30', { dispatch_agent: fingerprint({ schemaSha: schema }) })
    const current = toolset('1.0.31', { Task: fingerprint({ schemaSha: schema }) })
    const diff = diffRoster(previous, current)
    expect(diff.renamed).toEqual([{ from: 'dispatch_agent', to: 'Task' }])
    expect(diff.added).toEqual([])
    expect(diff.removed).toEqual([])
  })

  test('refuses an ambiguous rename: two additions sharing the removed schema stay add+remove', () => {
    const empty = 'empty-schema'.padEnd(64, '0')
    const previous = toolset('2.0.0', { OldTool: fingerprint({ schemaSha: empty }) })
    const current = toolset('2.0.1', {
      NewToolA: fingerprint({ schemaSha: empty }),
      NewToolB: fingerprint({ schemaSha: empty }),
    })
    const diff = diffRoster(previous, current)
    expect(diff.renamed).toEqual([])
    expect(diff.removed).toEqual(['OldTool'])
    expect(diff.added.sort()).toEqual(['NewToolA', 'NewToolB'])
  })
})

describe('lifespansOf', () => {
  test('tracks first/last versions, revision counts, and active status', () => {
    const stable = fingerprint()
    const v1 = fingerprint()
    const v2 = { ...v1, descriptionSha: 'rev2'.padEnd(64, '0') }
    const v3 = { ...v2, descriptionSha: 'rev3'.padEnd(64, '0'), schemaSha: 'schema2'.padEnd(64, '0') }
    const spans = lifespansOf([
      toolset('1.0.0', { Bash: stable, Legacy: fingerprint(), Task: v1 }),
      toolset('1.0.5', { Bash: stable, Task: v2 }),
      toolset('1.0.9', { Bash: stable, Task: v3 }),
    ])
    const byName = new Map(spans.map(span => [span.name, span]))

    const task = byName.get('Task')!
    expect([task.firstVersion, task.lastVersion, task.versionsPresent]).toEqual(['1.0.0', '1.0.9', 3])
    expect(task.descriptionRevisions).toBe(2)
    expect(task.schemaRevisions).toBe(1)
    expect(task.active).toBe(true)

    const legacy = byName.get('Legacy')!
    expect(legacy.active).toBe(false)
    expect([legacy.firstVersion, legacy.lastVersion]).toEqual(['1.0.0', '1.0.0'])

    expect(byName.get('Bash')!.descriptionRevisions).toBe(0)
  })

  test('a tool that disappears and returns counts only versions it was present', () => {
    const tool = fingerprint()
    const spans = lifespansOf([
      toolset('1.0.0', { Flaky: tool }),
      toolset('1.0.1', {}),
      toolset('1.0.2', { Flaky: tool }),
    ])
    const flaky = spans.find(span => span.name === 'Flaky')!
    expect(flaky.versionsPresent).toBe(2)
    expect([flaky.firstVersion, flaky.lastVersion]).toEqual(['1.0.0', '1.0.2'])
    expect(flaky.active).toBe(true)
  })
})
