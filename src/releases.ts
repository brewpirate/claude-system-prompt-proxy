#!/usr/bin/env bun
// Generates docs/releases.md — every published Claude Code CLI version with its release date and npm
// download count. A checked-in table is stale the day after it is written, so the document is generated,
// and regenerating it (`bun run releases`) is the way to update it.
//
// SOURCES
// - npm registry (registry.npmjs.org): the complete version list and each version's publish timestamp.
//   This is the ground truth — every install comes from here.
// - npm downloads API (api.npmjs.org): per-version download counts. npm only exposes the LAST 7 DAYS
//   per version; no cumulative endpoint exists, so the column is a popularity snapshot, not a total.
// - GitHub tags (github.com/anthropics/claude-code): linked where a tag exists. Tagging started partway
//   through the release history, so early versions have no tag; the version cell is plain text there.

import { z } from 'zod'
import { PACKAGE_NAME } from './config.ts'
import { compareVersions } from './versions.ts'

const GITHUB_REPO = 'anthropics/claude-code'
const OUTPUT_PATH = new URL('../docs/releases.md', import.meta.url).pathname
const VERSIONS_JSON_PATH = new URL('../corpus/versions.json', import.meta.url).pathname

const RegistryMeta = z.looseObject({
  // `time` maps every version to its publish instant, plus bookkeeping keys `created` and `modified`.
  time: z.record(z.string(), z.iso.datetime()),
  // Per-version manifests. `deprecated` carries npm's own verdict that a release was bad — the only
  // registry-backed evidence of a botched release (e.g. 0.2.109: "use 0.2.113 instead").
  versions: z.record(z.string(), z.looseObject({ deprecated: z.string().optional() })),
})

const WeeklyDownloads = z.looseObject({
  downloads: z.record(z.string(), z.number().int().nonnegative()),
})

const TagList = z.array(z.looseObject({ name: z.string() }))

async function fetchJson(url: string): Promise<unknown> {
  const response = await fetch(url, { headers: { 'user-agent': 'system-prompt-proxy releases generator' } })
  if (!response.ok) throw new Error(`${url} answered ${response.status}`)
  return response.json()
}

/**
 * All GitHub tag names. Best-effort: the table's substance comes from npm, so an unreachable or
 * rate-limited GitHub degrades to a table without links rather than no table.
 */
async function fetchTagNames(): Promise<Set<string>> {
  const names = new Set<string>()
  try {
    for (let page = 1; page <= 20; page += 1) {
      const batch = TagList.parse(await fetchJson(`https://api.github.com/repos/${GITHUB_REPO}/tags?per_page=100&page=${page}`))
      for (const tag of batch) names.add(tag.name)
      if (batch.length < 100) break
    }
  } catch (error) {
    process.stderr.write(`releases: GitHub tags unavailable, generating without tag links (${error instanceof Error ? error.message : String(error)})\n`)
  }
  return names
}

/** `26d 4h`, `4h 32m`, `18m` — coarse on purpose; publish-to-publish precision below a minute is noise. */
function formatGap(milliseconds: number): string {
  const totalMinutes = Math.round(milliseconds / 60_000)
  if (totalMinutes < 1) return '<1m'
  const days = Math.floor(totalMinutes / 1440)
  const hours = Math.floor((totalMinutes % 1440) / 60)
  const minutes = totalMinutes % 60
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`
  if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`
  return `${minutes}m`
}

async function main(): Promise<void> {
  const encodedPackage = encodeURIComponent(PACKAGE_NAME)
  const [meta, weekly, tagNames] = await Promise.all([
    fetchJson(`https://registry.npmjs.org/${PACKAGE_NAME}`).then(raw => RegistryMeta.parse(raw)),
    fetchJson(`https://api.npmjs.org/versions/${encodedPackage}/last-week`).then(raw => WeeklyDownloads.parse(raw)),
    fetchTagNames(),
  ])

  const releases = Object.entries(meta.time)
    .filter(([key]) => key !== 'created' && key !== 'modified')
    .sort(([left], [right]) => compareVersions(right, left)) // newest first

  // Gap = time since the CHRONOLOGICALLY previous publish, not the semver-previous one: a backport or
  // out-of-order publish would otherwise produce a negative or misleading gap. The first-ever release
  // has no predecessor.
  const byPublishTime = [...releases].sort(([, left], [, right]) => Date.parse(left) - Date.parse(right))
  const gapByVersion = new Map<string, string>()
  for (let index = 1; index < byPublishTime.length; index += 1) {
    const [version, publishedAt] = byPublishTime[index]!
    gapByVersion.set(version, formatGap(Date.parse(publishedAt) - Date.parse(byPublishTime[index - 1]![1])))
  }

  const generatedOn = new Date().toISOString().slice(0, 10)
  const totalWeekly = Object.values(weekly.downloads).reduce((sum, count) => sum + count, 0)

  const lines = [
    '# Claude Code CLI releases',
    '',
    `Every published version of [\`${PACKAGE_NAME}\`](https://www.npmjs.com/package/${PACKAGE_NAME}?activeTab=versions),`,
    `newest first. ${releases.length} versions, ${totalWeekly.toLocaleString('en-US')} downloads in the last week.`,
    '',
    `Generated ${generatedOn} by \`bun run releases\` — do not edit by hand; regenerate instead.`,
    '',
    '- **Released** is the npm publish time (UTC date), from the registry.',
    '- **Gap** is the time since the chronologically previous publish — how long that version was the',
    '  newest release. The first release has none.',
    '- **Downloads** cover the **last 7 days only** — npm exposes no cumulative per-version count, so this',
    '  is a snapshot of what is being installed now, not lifetime popularity.',
    `- Versions link to their [GitHub tag](https://github.com/${GITHUB_REPO}/tags) where one exists; tagging`,
    '  started partway through the release history, so early versions have none.',
    '- ⚠ marks a version npm has **deprecated** — the registry’s own verdict that the release was bad.',
    '  Its message follows the marker.',
    '',
    '| Version | Released | Gap | Downloads (last 7 days) |',
    '| --- | --- | ---: | ---: |',
  ]

  for (const [version, publishedAt] of releases) {
    const tag = `v${version}`
    const linked = tagNames.has(tag)
      ? `[${version}](https://github.com/${GITHUB_REPO}/releases/tag/${tag})`
      : version
    // "deprecated" as the entire message adds nothing beyond the marker itself, so it is not repeated.
    const deprecation = meta.versions[version]?.deprecated
    const cell =
      deprecation === undefined
        ? linked
        : `${linked} ⚠${deprecation.trim().toLowerCase() === 'deprecated' ? '' : ` *${deprecation.trim()}*`}`
    const count = weekly.downloads[version]
    lines.push(
      `| ${cell} | ${publishedAt.slice(0, 10)} | ${gapByVersion.get(version) ?? '—'} | ${count === undefined ? '—' : count.toLocaleString('en-US')} |`,
    )
  }

  await Bun.write(OUTPUT_PATH, `${lines.join('\n')}\n`)

  // Same registry fetch, second output: the version→date map every other generator reads
  // (models, version-docs, corrections). This is its only generator — before this it was made by hand.
  const dateMap: Record<string, string> = {}
  for (const [version, publishedAt] of releases) dateMap[version] = publishedAt.slice(0, 10)
  await Bun.write(VERSIONS_JSON_PATH, `${JSON.stringify(dateMap, null, 2)}\n`)
  process.stderr.write(`releases: wrote ${releases.length} versions to ${OUTPUT_PATH} and ${VERSIONS_JSON_PATH}\n`)
}

main().catch((error: unknown) => {
  process.stderr.write(`releases: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exit(1)
})
