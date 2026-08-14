// The admissibility rules. These are the reason the tool exists: without them a prompt composed for a
// model the account cannot reach gets filed as that model's prompt. Most of these situations cannot be
// produced on demand against the live API, so they are pinned here.

import { describe, expect, test } from 'bun:test'
import { contaminationMarkers, judge, classifyScreen, condensePane } from './capture.ts'
import type { PromptCandidate, UpstreamOutcome } from './proxy.ts'

function candidate(
  overrides: Omit<Partial<PromptCandidate>, 'upstream'> & { upstream?: Partial<UpstreamOutcome> | null },
): PromptCandidate {
  const { upstream, ...rest } = overrides
  return {
    bodyModel: 'claude-opus-5',
    promptText: 'You are a Claude agent.',
    promptBytes: 23,
    systemBlockBytes: [23],
    ccVersion: '2.1.223.d54',
    ccEntrypoint: 'sdk-cli',
    ccAttestation: false,
    ccWorkload: null,
    toolsSha256: null,
    toolCount: null,
    toolsJson: null,
    messagesJson: null,
    upstream:
      upstream === null
        ? null
        : { status: 200, errorType: null, errorMessage: null, servedModel: 'claude-opus-5', transportError: null, ...upstream },
    ...rest,
  }
}

describe('judge', () => {
  test('admits a request the API served with the model that was asked for', () => {
    expect(judge(candidate({}), 'claude-opus-5')).toBeNull()
  })

  test('admits a dated snapshot as the model it is a snapshot of', () => {
    const served = candidate({ upstream: { servedModel: 'claude-opus-5-20260101' } })
    expect(judge(served, 'claude-opus-5')).toBeNull()
  })

  test('admits an alias resolving to a concrete id', () => {
    expect(judge(candidate({ bodyModel: 'claude-opus-5' }), 'opus')).toBeNull()
  })

  test('excludes a sibling model posing as a dated snapshot of the request', () => {
    // claude-sonnet-4 -> claude-sonnet-4-5 is a different model; only a -YYYYMMDD tail is a snapshot.
    expect(judge(candidate({ bodyModel: 'claude-sonnet-4-5' }), 'claude-sonnet-4')?.reason).toBe('model-remapped')
  })

  test('excludes the API serving a sibling model, not just an unrelated one', () => {
    const verdict = judge(
      candidate({ bodyModel: 'claude-sonnet-4', upstream: { servedModel: 'claude-sonnet-4-5' } }),
      'claude-sonnet-4',
    )
    expect(verdict?.reason).toBe('model-substituted')
  })

  test('excludes a model the API does not know, even though a prompt was sent', () => {
    const missing = candidate({
      bodyModel: 'claude-does-not-exist-9',
      upstream: { status: 404, errorType: 'not_found_error', errorMessage: 'model: claude-does-not-exist-9', servedModel: null },
    })
    expect(judge(missing, 'claude-does-not-exist-9')).toEqual({
      reason: 'model-unavailable',
      detail: 'API answered 404: model: claude-does-not-exist-9',
    })
  })

  test('classifies a 404 from the error type even if the status is unusual', () => {
    const missing = candidate({ upstream: { status: 400, errorType: 'not_found_error', errorMessage: 'model: x', servedModel: null } })
    expect(judge(missing, 'claude-opus-5')?.reason).toBe('model-unavailable')
  })

  test('excludes other API failures without claiming the model is missing', () => {
    const overloaded = candidate({ upstream: { status: 529, errorType: 'overloaded_error', errorMessage: 'Overloaded', servedModel: null } })
    expect(judge(overloaded, 'claude-opus-5')).toEqual({
      reason: 'upstream-error',
      detail: 'API answered 529: Overloaded',
    })
  })

  test('excludes a run whose request never reached the API', () => {
    const offline = candidate({ upstream: { status: 0, transportError: 'getaddrinfo ENOTFOUND', servedModel: null } })
    expect(judge(offline, 'claude-opus-5')).toEqual({ reason: 'transport-error', detail: 'getaddrinfo ENOTFOUND' })
  })

  test('excludes a prompt the CLI composed for a different model than was requested', () => {
    const remapped = candidate({ bodyModel: 'claude-sonnet-5' })
    expect(judge(remapped, 'claude-opus-5')).toEqual({
      reason: 'model-remapped',
      detail: 'the CLI sent model claude-sonnet-5 for --model claude-opus-5',
    })
  })

  test('excludes a request the API silently served with a different model', () => {
    const substituted = candidate({ upstream: { servedModel: 'claude-sonnet-5' } })
    expect(judge(substituted, 'claude-opus-5')).toEqual({
      reason: 'model-substituted',
      detail: 'requested claude-opus-5 but the API served claude-sonnet-5',
    })
  })

  test('prefers the client-side remap over the API error it causes', () => {
    const both = candidate({
      bodyModel: 'claude-sonnet-5',
      upstream: { status: 404, errorType: 'not_found_error', errorMessage: 'model: claude-sonnet-5', servedModel: null },
    })
    expect(judge(both, 'claude-opus-5')?.reason).toBe('model-remapped')
  })

  test('admits a success whose response never echoed a model rather than guessing', () => {
    expect(judge(candidate({ upstream: { servedModel: null } }), 'claude-opus-5')).toBeNull()
  })

  test('excludes when no response was ever observed', () => {
    expect(judge(candidate({ upstream: null }), 'claude-opus-5')?.reason).toBe('upstream-error')
  })
})

describe('contaminationMarkers', () => {
  test('flags the real home path and git status output, and nothing else', () => {
    expect(contaminationMarkers('memory at /home/user/.claude/projects/x', '/home/user')).toHaveLength(1)
    expect(contaminationMarkers('gitStatus: This is the git status', '/home/user')).toHaveLength(1)
    expect(contaminationMarkers('a clean prompt at /tmp/system-prompt-capture-home', '/home/user')).toHaveLength(0)
  })
})

describe('screen rules', () => {
  test('login outranks trust and onboarding wording sharing a screen', () => {
    const welcome = 'Welcome to Claude Code\nSelect login method:\n1. Claude account with subscription\nEnter to confirm'
    expect(classifyScreen(welcome)?.name).toBe('login screen')
    expect(classifyScreen(welcome)?.response).toBe('bail')
  })

  test('classifies the known dialogs and the input box', () => {
    expect(classifyScreen('Do you trust the files in this folder?\n1. Yes, proceed')?.name).toBe('trust dialog')
    expect(classifyScreen('Choose the text style that looks best with your terminal')?.name).toBe('onboarding/theme dialog')
    expect(classifyScreen('╭──╮\n│ > │\n? for shortcuts')?.name).toBe('input box')
  })

  test('an unknown screen classifies as null — the bail-and-log path', () => {
    expect(classifyScreen('Some brand new dialog nobody has seen before')).toBeNull()
  })

  test('condensePane keeps content and drops borders so the diagnostic tail is substance', () => {
    const pane = '╭────────╮\n│        │\n  Select login method:  \n────────\n\n  1. Claude account\n╰────────╯'
    const condensed = condensePane(pane)
    expect(condensed).toContain('Select login method:')
    expect(condensed).toContain('1. Claude account')
    expect(condensed).not.toMatch(/^[─│╭╮╰╯]+$/m)
  })
})

  test('classifies the effort-selection onboarding dialog (Opus 4.6 launch window)', () => {
    const pane = 'Welcome to Opus 4.6\nEffort in Opus 4.6\nEffort lets you control thinking intensity in Opus 4.6.\nYou can always change effort in /model later.\n❯ 1. Use high effort (current)  Best for the hardest tasks\n2. Use medium effort'
    expect(classifyScreen(pane)?.name).toBe('effort dialog')
    expect(classifyScreen(pane)?.response).toBe('answer')
  })

  test('residual answered-dialog text above a live input box classifies as input box (1.0.45 loop)', () => {
    const residue = 'Do you trust the files in this folder?\n1. Yes, proceed\n'
    const scrollback = Array.from({ length: 25 }, (_, i) => `tip line ${i}`).join('\n')
    const live = '│ >                          │\n? for shortcuts'
    expect(classifyScreen(`${residue}${scrollback}\n${live}`)?.name).toBe('input box')
    // A LIVE trust dialog (at the bottom) still classifies as trust.
    expect(classifyScreen(`${scrollback}\nDo you trust the files in this folder?\n❯ 1. Yes, proceed`)?.name).toBe('trust dialog')
  })
