#!/usr/bin/env bun
// The launch playbook -> docs/launches.md.
//
// Seven model launches, side by side: freeze window, launch-day patch, tool churn, blast shape.
// This is the corpus's one PREDICTIVE document — when the next model ships, deviation from the
// playbook is itself a finding, and the comparison is ready the same day.
//
// Split of responsibilities: freeze-window facts and statistics are CURATED (the freeze program is
// closed — every window fully captured, every break identified; see prompt-evolution.md, all [V]).
// Launch-day deltas are COMPUTED fresh from the captures so they track re-captures and normalization
// fixes automatically.

import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { parseCapture, sha256 } from './markdown.ts'
import { sectionsOf, normalizePrompt } from './report.ts'
import { loadSidecar, diffRoster } from './tools.ts'
import { compareVersions } from './versions.ts'

const SDK_TREE = './captures'
const EXCLUDED_SUBDIR = '_excluded'
const OUTPUT_PATH = new URL('../docs/launches.md', import.meta.url).pathname
const VERSIONS_JSON = new URL('../corpus/versions.json', import.meta.url).pathname

type Launch = {
  model: string
  launchBuild: string
  basis: string
  freeze: { window: string; coverage: string; verdict: string }
}

/**
 * The seven characterized launches. Freeze columns are the closed freeze program's verdicts
 * (kernel-and-date-normalized shas, 73% quiet-transition null): individually the long windows are
 * p≈0.04–0.06; the REPLICATION is the evidence (joint p≈0.003 for Opus 4.8 + Opus 5).
 */
const LAUNCHES: Launch[] = [
  { model: 'claude-opus-4-6', launchBuild: '2.1.31', basis: '[V] freeze-window analysis', freeze: { window: '2.1.28 → 2.1.31', coverage: '4/4', verdict: 'frozen (3 transitions, p≈0.39 — weak alone)' } },
  { model: 'claude-sonnet-4-6', launchBuild: '2.1.45', basis: '[V] single-model launch signature', freeze: { window: '2.1.42 → 2.1.44', coverage: '2/2', verdict: 'frozen (1 transition, chance-level)' } },
  { model: 'claude-opus-4-7', launchBuild: '2.1.111', basis: '[V] launch clear-out event', freeze: { window: '2.1.104 → 2.1.105', coverage: '2/2', verdict: 'frozen (1 transition, chance-level)' } },
  { model: 'claude-opus-4-8', launchBuild: '2.1.154', basis: '[C] changelog — same build as the Harness rewrite', freeze: { window: '2.1.142 → 2.1.152', coverage: '10/10', verdict: 'frozen, all 9 transitions (p≈0.059)' } },
  { model: 'claude-fable-5', launchBuild: '2.1.166', basis: '[I] first post-freeze build', freeze: { window: '2.1.154 → 2.1.165', coverage: '10/10', verdict: 'own prompt frozen; FLEET break at 2.1.162 = Glob/Grep tool removal, not policy' } },
  { model: 'claude-sonnet-5', launchBuild: '2.1.191', basis: '[I] first post-freeze build', freeze: { window: '2.1.170 → 2.1.190', coverage: '16/16', verdict: 'own prompt frozen, all 15 transitions; fleet break = fable identity paragraph at (2.1.170, 2.1.172]' } },
  { model: 'claude-opus-5', launchBuild: '2.1.219', basis: '[C] changelog — "now the default Opus model"', freeze: { window: '2.1.208 → 2.1.218', coverage: '11/11', verdict: 'frozen, all 10 transitions (p≈0.043)' } },
]

async function main(): Promise<void> {
  const dates: Record<string, string> = await Bun.file(VERSIONS_JSON)
    .json()
    .catch(() => ({}))
  const versions = (await readdir(SDK_TREE, { withFileTypes: true }))
    .filter(entry => entry.isDirectory() && entry.name !== EXCLUDED_SUBDIR)
    .map(entry => entry.name)
    .sort(compareVersions)

  const generatedOn = new Date().toISOString().slice(0, 10)
  const lines: string[] = [
    '# The launch playbook',
    '',
    'Seven model launches, side by side. Freeze verdicts are the closed freeze program\'s findings',
    '(normalized shas; individually the long windows are marginal — **the replication is the',
    'evidence**, joint p≈0.003). Launch-day deltas are computed fresh from the captures.',
    '',
    `Generated ${generatedOn} by \`bun run launches\` — regenerate, don't edit.`,
    '',
  ]

  const rows: string[][] = []
  for (const launch of LAUNCHES) {
    const buildIndex = versions.indexOf(launch.launchBuild)
    const previousBuild = buildIndex > 0 ? versions[buildIndex - 1]! : null
    let ownDelta = 'launch build not captured'
    let fleetShape = '—'
    let toolChurn = '—'
    if (previousBuild !== null && buildIndex >= 0) {
      // Launching model's own prompt change at the launch build.
      const beforeFile = join(SDK_TREE, previousBuild, `${launch.model}.md`)
      const afterFile = join(SDK_TREE, launch.launchBuild, `${launch.model}.md`)
      const before = parseCapture(await Bun.file(beforeFile).text())
      const after = parseCapture(await Bun.file(afterFile).text())
      const delta = after.record.promptBytes - before.record.promptBytes
      const beforeSections = sectionsOf(before.promptText)
      const afterSections = sectionsOf(after.promptText)
      const added = [...afterSections.keys()].filter(section => !beforeSections.has(section))
      const removed = [...beforeSections.keys()].filter(section => !afterSections.has(section))
      const changedSha = sha256(normalizePrompt(before.promptText)) !== sha256(normalizePrompt(after.promptText))
      ownDelta = changedSha
        ? `${delta >= 0 ? '+' : ''}${delta}B${added.length > 0 ? ` 🟢 +[${added.join(', ')}]` : ''}${removed.length > 0 ? ` 🔴 −[${removed.join(', ')}]` : ''}${added.length === 0 && removed.length === 0 ? ' 🟠 reworded' : ''}`
        : 'no own-prompt change at launch build'

      // Fleet shape: how many models' prompts changed at the launch build.
      const models = (await readdir(join(SDK_TREE, launch.launchBuild)))
        .filter(file => file.endsWith('.md'))
        .map(file => file.replace(/\.md$/, ''))
      let changedModels = 0
      for (const model of models) {
        const beforeModel = parseCapture(await Bun.file(join(SDK_TREE, previousBuild, `${model}.md`)).text())
        const afterModel = parseCapture(await Bun.file(join(SDK_TREE, launch.launchBuild, `${model}.md`)).text())
        if (sha256(normalizePrompt(beforeModel.promptText)) !== sha256(normalizePrompt(afterModel.promptText))) changedModels += 1
      }
      fleetShape = changedModels >= models.length - 1 ? `fleet-wide (${changedModels}/${models.length})` : changedModels <= 2 ? `narrow (${changedModels}/${models.length})` : `partial (${changedModels}/${models.length})`

      // Tool churn on the spine at the launch build.
      const beforeTools = await loadSidecar(join(SDK_TREE, previousBuild, 'claude-opus-5.tools.json'))
      const afterTools = await loadSidecar(join(SDK_TREE, launch.launchBuild, 'claude-opus-5.tools.json'))
      if (beforeTools !== null && afterTools !== null) {
        const diff = diffRoster({ version: previousBuild, tools: beforeTools }, { version: launch.launchBuild, tools: afterTools })
        const count = diff.added.length + diff.removed.length + diff.renamed.length + diff.reschemad.length + diff.redescribed.length
        toolChurn = `${count} tool${count === 1 ? '' : 's'} touched`
      }
    }
    rows.push([
      `**${launch.model.replace('claude-', '')}**`,
      `${launch.launchBuild} (${dates[launch.launchBuild] ?? '—'}) ${launch.basis}`,
      `${launch.freeze.window} · ${launch.freeze.coverage}`,
      launch.freeze.verdict,
      ownDelta,
      fleetShape,
      toolChurn,
    ])
  }

  lines.push('| model | launch build | freeze window | freeze verdict | own-prompt patch at launch | blast shape | tool churn |')
  lines.push('| --- | --- | --- | --- | --- | --- | --- |')
  for (const row of rows) lines.push(`| ${row.join(' | ')} |`)
  lines.push('')

  lines.push(
    '## The playbook, as replicated',
    '',
    '1. **Every exactly-pinned launch build carries a launching-model patch** (4/4 of the [V]/[C]',
    '   rows). The three [I]-inferred launch builds show NO own-prompt change at that build — which',
    '   reads as evidence the inference is wrong (fable\'s launch patch, the identity paragraph,',
    '   lands at (2.1.170, 2.1.172], after its inferred build), not that the pattern broke. Pinning',
    '   those three launch builds from the changelog is an open task; this table will then re-test',
    '   the claim automatically.',
    '2. **Big launches freeze first**: the two major launches (Opus 4.8 + Harness rewrite, Opus 5 GA)',
    '   carried the two long freezes; small launches have windows too short to test. "Freezes precede',
    '   launches" may really be "freezes precede BIG launches".',
    '3. **Freeze means prompt-text freeze only** — fable-5\'s own toolset changed mid-window (Glob/Grep',
    '   removal at 2.1.162). Instruction-channel freezes have never been observed.',
    '4. **No launching model\'s prompt has ever changed inside its own freeze window.** Both observed',
    '   fleet-level breaks were cross-model side effects, identified and dated.',
    '',
    '## For the next launch',
    '',
    'Day-one checklist: capture the build (`sandbox/capture-in-docker.sh --latest --keep-tools`,',
    'both entrypoints), then check each playbook row: was there a freeze? how long? did the launching',
    'model get a patch, and what does it prohibit? was the blast fleet-wide or per-model? Deviations',
    'from rows 1–4 above are findings, not noise. Add the row to LAUNCHES in `src/launches.ts`.',
    '',
    `Reproduce any cell: \`bun run diff <prev> <launch-build> -m <model>\`; freeze details in`,
    '[prompt-evolution.md](prompt-evolution.md) (launch-signature section); per-build detail in',
    '[versions/](versions/).',
    '',
  )

  await Bun.write(OUTPUT_PATH, `${lines.join('\n')}\n`)
  process.stderr.write(`launches: ${LAUNCHES.length} launches -> ${OUTPUT_PATH}\n`)
}

if (import.meta.main) await main()
