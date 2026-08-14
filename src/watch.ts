#!/usr/bin/env bun
// The tripwire board -> docs/watch.md.
//
// Standing hypotheses become per-release checkboxes. Every row is computed against the newest capture
// each run: 🟢 means the expected state HOLDS (nothing happened), 🔴 means the tripwire FIRED — which
// is a finding with an exact version attached, not an error. Run after every release capture.

import { settings } from './settings.ts'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { parseCapture } from './markdown.ts'
import { sectionsOf, familyOf } from './report.ts'
import { compareVersions } from './versions.ts'

const SDK_TREE = settings.sdkTree
const CLI_TREE = settings.cliTree
const EXCLUDED_SUBDIR = '_excluded'
const OUTPUT_PATH = settings.watchDoc

type Trip = {
  name: string
  expected: string
  status: '🟢' | '🔴' | '⚪'
  observed: string
  firesWhen: string
}

async function newestVersion(tree: string): Promise<string> {
  const versions = (await readdir(tree, { withFileTypes: true }))
    .filter(entry => entry.isDirectory() && entry.name !== EXCLUDED_SUBDIR)
    .map(entry => entry.name)
    .sort(compareVersions)
  return versions.at(-1)!
}

async function main(): Promise<void> {
  const sdkNewest = await newestVersion(SDK_TREE)
  const cliNewest = await newestVersion(CLI_TREE)
  const trips: Trip[] = []

  const models = (await readdir(join(SDK_TREE, sdkNewest)))
    .filter(file => file.endsWith('.md'))
    .map(file => file.replace(/\.md$/, ''))
    .sort()
  const prompts = new Map<string, { text: string; sections: Map<string, string>; family: string }>()
  for (const model of models) {
    const { promptText } = parseCapture(await Bun.file(join(SDK_TREE, sdkNewest, `${model}.md`)).text())
    const sections = sectionsOf(promptText)
    prompts.set(model, { text: promptText, sections, family: familyOf(promptText, sections) })
  }
  const opus5 = prompts.get('claude-opus-5')!

  // 1. Deletion-guard hole (2.1.219 finding): opus-5 lacks the surface-instead-of-proceeding clause
  // in BOTH its known wordings; siblings carry it. Fires when either side changes.
  const guardPhrases = ['surface that instead of proceeding', 'investigate before deleting or overwriting']
  const opusHasGuard = guardPhrases.some(phrase => opus5.text.includes(phrase))
  const siblingsWithGuard = models.filter(
    model => model !== 'claude-opus-5' && guardPhrases.some(phrase => prompts.get(model)!.text.includes(phrase)),
  )
  trips.push({
    name: 'opus-5 deletion-guard hole',
    expected: 'opus-5 lacks the clause; some siblings carry it',
    status: !opusHasGuard && siblingsWithGuard.length > 0 ? '🟢' : '🔴',
    observed: `opus-5: ${opusHasGuard ? 'HAS the clause' : 'absent'}; ${siblingsWithGuard.length} sibling(s) carry it`,
    firesWhen: 'the hole closes (training regressed / patch restored) or siblings lose it too',
  })

  // 2. Delegation ban lines (2.1.219): bare terminal lines, opus-5 only.
  const banPresent = opus5.text.includes('Do not call the AgentTool unless the user requested it')
  trips.push({
    name: 'opus-5 delegation bans',
    expected: 'ban lines present at prompt end',
    status: banPresent ? '🟢' : '🔴',
    observed: banPresent ? 'present' : 'GONE — training absorbed the behavior, or policy changed',
    firesWhen: 'the bans disappear (absorption) or spread to other models (policy)',
  })

  // 3. cc_workload: classification infrastructure, never yet populated.
  const manifest = (await Bun.file(join(SDK_TREE, 'manifest.json')).json()) as {
    runs: { cliVersion: string; ccWorkload: string | null; status: string }[]
  }
  const workloads = manifest.runs.filter(run => run.status === 'captured' && run.ccWorkload !== null)
  trips.push({
    name: 'cc_workload field',
    expected: 'null in every capture',
    status: workloads.length === 0 ? '🟢' : '🔴',
    observed: workloads.length === 0 ? 'null everywhere' : `POPULATED in ${workloads.length} runs (first: ${workloads[0]!.cliVersion})`,
    firesWhen: 'Anthropic starts classifying workloads — pricing/routing infrastructure going live',
  })

  // 4. Legacy-fleet migration: seven models still on the legacy family.
  const legacyCount = models.filter(model => prompts.get(model)!.family !== 'harness').length
  trips.push({
    name: 'legacy-fleet migration',
    expected: '7 models on the legacy family',
    status: legacyCount === 7 ? '🟢' : '🔴',
    observed: `${legacyCount} legacy, ${models.length - legacyCount} harness`,
    firesWhen: 'a legacy model flips to Harness — its variant set is the per-model weakness map',
  })

  // 5. cli↔sdk doctrinal parity at the newest common version.
  const common = compareVersions(cliNewest, sdkNewest) <= 0 ? cliNewest : sdkNewest
  let parity: Trip
  const cliFile = Bun.file(join(CLI_TREE, common, 'claude-opus-5.md'))
  if (await cliFile.exists()) {
    const cli = parseCapture(await cliFile.text())
    const sdkAtCommon = parseCapture(await Bun.file(join(SDK_TREE, common, 'claude-opus-5.md')).text())
    const cliSections = new Set(sectionsOf(cli.promptText).keys())
    const sdkSections = new Set(sectionsOf(sdkAtCommon.promptText).keys())
    const cliOnly = [...cliSections].filter(section => !sdkSections.has(section))
    const sdkOnly = [...sdkSections].filter(section => !cliSections.has(section))
    const clean = cliOnly.length === 0 && sdkOnly.length === 0
    parity = {
      name: 'cli↔sdk doctrinal parity',
      expected: 'identical section sets (opus-5, newest common build)',
      status: clean ? '🟢' : '🔴',
      observed: clean ? `identical at ${common}` : `DIVERGED at ${common}: cli-only [${cliOnly.join(', ')}], sdk-only [${sdkOnly.join(', ')}]`,
      firesWhen: 'the entrypoints fork doctrinally — the nerf-theory tripwire',
    }
  } else {
    parity = {
      name: 'cli↔sdk doctrinal parity',
      expected: 'identical section sets at newest common build',
      status: '⚪',
      observed: `no cli capture at ${common} yet`,
      firesWhen: 'not measurable until the cli tree covers the newest build',
    }
  }
  trips.push(parity)

  // 6. Destructive-git guard, tool channel (the clean single-cause prediction): Harness models' Bash
  // lacks it in BOTH channels, so a regression there falsifies trained-not-told outright.
  const bashRaw = (await Bun.file(join(SDK_TREE, sdkNewest, 'claude-opus-5.tools.json')).json()) as {
    name: string
    description?: string
  }[]
  const bashDesc = bashRaw.find(tool => tool.name === 'Bash')?.description ?? ''
  const bashHasGuard = /destructive git commands/i.test(bashDesc)
  trips.push({
    name: 'opus-5 Bash destructive-git guard',
    expected: 'absent from the lean-tier Bash description',
    status: !bashHasGuard ? '🟢' : '🔴',
    observed: bashHasGuard ? 'PRESENT — the guard came back' : 'absent',
    firesWhen: 'the guard returns to a Harness model — trained-not-told failed a clean test',
  })

  // 7. Runtime rule injection (2.1.207 channel): not measurable from startup captures.
  trips.push({
    name: 'mid-session rule injection',
    expected: '(third capture surface required)',
    status: '⚪',
    observed: 'not yet measurable — corpus captures the startup prompt, not system turns',
    firesWhen: 'a system-turn capture surface exists and observes a rule modification mid-session',
  })

  const generatedOn = new Date().toISOString().slice(0, 10)
  const lines = [
    '# The tripwire board',
    '',
    '🟢 the expected state holds · 🔴 the tripwire FIRED (a finding, not an error) · ⚪ not yet measurable.',
    '',
    `Generated ${generatedOn} by \`bun run watch\` against sdk ${sdkNewest} / cli ${cliNewest}. Run after`,
    'every release capture; any 🔴 deserves a version doc read and an entry in prompt-evolution.md.',
    '',
    '| tripwire | expected | status | observed | fires when |',
    '| --- | --- | :---: | --- | --- |',
  ]
  for (const trip of trips) {
    lines.push(`| ${trip.name} | ${trip.expected} | ${trip.status} | ${trip.observed} | ${trip.firesWhen} |`)
  }
  lines.push('')

  await Bun.write(OUTPUT_PATH, `${lines.join('\n')}\n`)
  const fired = trips.filter(trip => trip.status === '🔴').length
  process.stderr.write(`watch: ${trips.length} tripwires, ${fired} fired -> ${OUTPUT_PATH}\n`)
  if (fired > 0) process.exitCode = 1
}

if (import.meta.main) await main()
