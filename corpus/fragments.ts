#!/usr/bin/env bun
// Fragment ingest — index an EXTERNAL, statically-extracted prompt corpus so that the wire corpus can
// judge it.
//
// WHAT THIS INGESTS: Piebald-AI/claude-code-system-prompts (MIT), a repository of prompt strings pulled
// by script out of Claude Code's compiled bundle, one commit and tag per CLI version. It is the best
// public inventory of what strings *exist* in a build.
//
// WHAT IT IS NOT: evidence that anything was sent. Static extraction recovers string literals; it cannot
// recover which of them a given version x model x entrypoint actually composes, in what order, or with
// what interpolated. Measured against our own captures at 2.1.223, assembling the published strings
// reproduces roughly half of a real prompt and 7% of the published strings appear in any real prompt at
// all. So every row this script writes is a CLAIM, and the point of writing it down is that
// `corpus/validate.ts` can then ask the wire corpus which claims hold.
//
// The tables are FK-free onto `line_texts` on purpose — see the schema note above `FragmentSourceFields`.
//
// Usage:
//   bun run fragments                      # every published version we also have captures for
//   bun run fragments --all                # every published version, captured or not
//   bun run fragments -v 2.1.223,2.1.229   # named versions
//   bun run fragments --refresh            # git fetch the cache first

import { readdir } from 'node:fs/promises'
import { existsSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import type { Transaction } from 'kysely'
import { settings } from '../src/settings.ts'
import {
  FragmentFields,
  FragmentLineFields,
  FragmentSourceFields,
  FragmentVersionFields,
  SCHEMA_SQL,
  assertSchema,
  openDb,
  type DB,
  type FragmentLineInsert,
} from './schema.ts'
import { normalizeLine, sha, versionSort } from './ingest.ts'

const DB_PATH = settings.corpusDb
const FRAGMENT_DIR = 'system-prompts'
const LINE_BATCH = 500

type Category = 'system-prompt' | 'system-reminder' | 'agent' | 'tool' | 'skill' | 'data' | 'other'
const CATEGORIES: Category[] = ['system-prompt', 'system-reminder', 'agent', 'tool', 'skill', 'data']

/**
 * Their filename prefix is their own claim about what kind of prompt a string is — the only such label
 * that exists, since the extraction has no access to the call site. `system-prompt-` and
 * `system-reminder-` both start with `system`, so the longest prefix wins.
 */
export function categoryOf(filename: string): Category {
  const match = CATEGORIES.filter(category => filename.startsWith(`${category}-`)).sort(
    (a, b) => b.length - a.length,
  )[0]
  return match ?? 'other'
}

/**
 * An interpolation carrying a ternary, a call, or a boolean operator. Such a string is not text with
 * holes in it: it is an expression whose value depends on runtime state the published corpus does not
 * carry, so no amount of concatenation renders it. `system-prompt-harness-instructions.md` at 2.1.223 is
 * the canonical case — it opens with a ternary on the output-style config and calls a guidance function
 * whose output appears nowhere in the repository.
 */
export function hasLogic(body: string): boolean {
  return /\$\{[^}]*(?:\?|&&|\|\||\(|!==|===|==|!=)/.test(body)
}

export type ParsedFragment = {
  name: string
  category: Category
  declaredVersion: string | null
  body: string
  bodySha: string
  hasVars: boolean
  hasLogic: boolean
  /** Non-blank lines, numbered within the fragment. Blank lines carry no join value, as in `lines`. */
  lines: { text: string; lineNo: number }[]
}

/**
 * Strip the HTML-comment frontmatter and read the one field worth keeping: `ccVersion`, their claim
 * about when the string last changed. Their format has been stable across the whole tagged history
 * (checked at v2.0.15, v2.0.60, v2.1.100, v2.1.223), with quoting the only variation.
 */
export function parseFragment(filename: string, raw: string): ParsedFragment {
  const header = /^<!--([\s\S]*?)-->\n?/.exec(raw)
  const declared = header ? /^\s*ccVersion:\s*['"]?([\w.]+)['"]?\s*$/m.exec(header[1] ?? '')?.[1] ?? null : null
  // Blank lines flanking the body are an artifact of writing a string into a file next to a frontmatter
  // comment, not part of the string. Stripping both ends keeps `body_sha` an identity key rather than a
  // record of their formatting — and it cannot affect a verdict, since only non-blank lines are joined.
  const body = (header ? raw.slice(header[0].length) : raw).replace(/^\n+/, '').replace(/\n+$/, '')
  const lines = body
    .split('\n')
    .map((text, index) => ({ text, lineNo: index + 1 }))
    .filter(line => line.text.trim().length > 0)
  return {
    name: filename,
    category: categoryOf(filename),
    declaredVersion: declared,
    body,
    bodySha: sha(body),
    hasVars: body.includes('${'),
    hasLogic: hasLogic(body),
    lines,
  }
}

function git(args: string[], cwd: string, stdin?: Buffer): { ok: boolean; stdout: Buffer; stderr: string } {
  const result = Bun.spawnSync(['git', ...args], {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
    ...(stdin === undefined ? {} : { stdin }),
  })
  return {
    ok: result.exitCode === 0,
    stdout: Buffer.from(result.stdout),
    stderr: new TextDecoder().decode(result.stderr).trim(),
  }
}

/** Clone on first use, fetch only when asked: an ingest should not silently move the goalposts. */
function ensureRepo(refresh: boolean): void {
  const cache = settings.fragmentsCache
  if (!existsSync(cache)) {
    process.stderr.write(`fragments: cloning ${settings.fragmentsRepo}\n`)
    // `.local/` may not exist yet, and a spawn into a missing cwd fails as ENOENT on the binary —
    // an error that reads as "git is not installed".
    const parent = dirname(cache)
    mkdirSync(parent, { recursive: true })
    const cloned = git(['clone', '--quiet', settings.fragmentsRepo, cache], parent)
    if (!cloned.ok) throw new Error(`clone failed: ${cloned.stderr}`)
    return
  }
  if (refresh) {
    const fetched = git(['fetch', '--quiet', '--tags', 'origin'], cache)
    if (!fetched.ok) throw new Error(`fetch failed: ${fetched.stderr}`)
  }
}

/** Published versions, newest last. Their tag is `v<version>`. */
function publishedVersions(): string[] {
  const tags = git(['tag', '--list', 'v*'], settings.fragmentsCache)
  if (!tags.ok) throw new Error(`git tag failed: ${tags.stderr}`)
  return tags.stdout
    .toString('utf8')
    .split('\n')
    .map(tag => tag.trim().replace(/^v/, ''))
    .filter(Boolean)
    .sort((a, b) => versionSort(a) - versionSort(b))
}

/** Versions our own capture trees hold — the join set, and the default target. */
async function capturedVersions(): Promise<Set<string>> {
  const versions = new Set<string>()
  for (const tree of [settings.sdkTree, settings.cliTree]) {
    try {
      for (const entry of await readdir(tree, { withFileTypes: true })) {
        if (entry.isDirectory() && entry.name !== '_excluded') versions.add(entry.name)
      }
    } catch {
      continue // tree absent
    }
  }
  return versions
}

/**
 * Every fragment file at one tag, read straight out of the object database.
 *
 * One `git cat-file --batch` per version rather than one `git show` per file: at 255 versions x ~620
 * files the per-file form is 158k process spawns, which dominates the whole ingest. The batch protocol
 * answers `<sha> blob <size>\n<size bytes>\n` per request, so the reply is walked by byte offset —
 * splitting the buffer on newlines would corrupt any file containing a line that parses as a header.
 */
function readFragmentTree(version: string): { commit: string; files: { name: string; raw: string }[] } {
  const cache = settings.fragmentsCache
  const tag = `v${version}`
  const rev = git(['rev-parse', `${tag}^{commit}`], cache)
  if (!rev.ok) throw new Error(`unknown tag ${tag}: ${rev.stderr}`)
  const commit = rev.stdout.toString('utf8').trim()

  const tree = git(['ls-tree', '-r', tag, '--', FRAGMENT_DIR], cache)
  if (!tree.ok) throw new Error(`ls-tree failed for ${tag}: ${tree.stderr}`)
  const entries = tree.stdout
    .toString('utf8')
    .split('\n')
    .map(row => /^\S+ blob (\S+)\t(.+)$/.exec(row))
    .filter((match): match is RegExpExecArray => match !== null)
    .map(match => ({ blob: match[1] as string, path: match[2] as string }))
    .filter(entry => entry.path.endsWith('.md'))
  if (entries.length === 0) return { commit, files: [] }

  const batch = git(['cat-file', '--batch'], cache, Buffer.from(`${entries.map(e => e.blob).join('\n')}\n`))
  if (!batch.ok) throw new Error(`cat-file failed for ${tag}: ${batch.stderr}`)

  const files: { name: string; raw: string }[] = []
  let offset = 0
  for (const entry of entries) {
    const newline = batch.stdout.indexOf(0x0a, offset)
    if (newline < 0) throw new Error(`truncated cat-file reply for ${tag}`)
    const header = batch.stdout.subarray(offset, newline).toString('utf8')
    const size = /^\S+ blob (\d+)$/.exec(header)?.[1]
    if (size === undefined) throw new Error(`unexpected cat-file header for ${tag}: ${header}`)
    const start = newline + 1
    const end = start + Number.parseInt(size, 10)
    files.push({ name: entry.path.slice(`${FRAGMENT_DIR}/`.length), raw: batch.stdout.subarray(start, end).toString('utf8') })
    offset = end + 1 // the batch protocol writes a newline after each object
  }
  return { commit, files }
}

async function insertVersion(params: {
  trx: Transaction<DB>
  version: string
  commit: string
  fragments: ParsedFragment[]
  known: Map<string, number>
}): Promise<{ lines: number }> {
  const { trx, version, commit, fragments, known } = params

  await trx
    .insertInto('fragment_sources')
    .values(
      FragmentSourceFields.parse({
        repo: settings.fragmentsRepo,
        commit_sha: commit,
        version,
        version_sort: versionSort(version),
        fragment_count: fragments.length,
        ingested_at: new Date().toISOString(),
      }),
    )
    .onConflict(oc => oc.columns(['repo', 'version']).doUpdateSet({ commit_sha: commit, fragment_count: fragments.length }))
    .execute()
  const source = await trx
    .selectFrom('fragment_sources')
    .select('id')
    .where('repo', '=', settings.fragmentsRepo)
    .where('version', '=', version)
    .executeTakeFirstOrThrow()

  let lineRows = 0
  const lineBatch: FragmentLineInsert[] = []
  for (const fragment of fragments) {
    // Dedup by (name, body): a string that survives 60 releases is one row, linked 60 times. Without
    // this the table would count how long a string lived as though it were how many strings there are.
    const key = `${fragment.name} ${fragment.bodySha}`
    let fragmentId = known.get(key)
    if (fragmentId === undefined) {
      await trx
        .insertInto('fragments')
        .values(
          FragmentFields.parse({
            body_sha: fragment.bodySha,
            name: fragment.name,
            category: fragment.category,
            declared_version: fragment.declaredVersion,
            byte_len: Buffer.byteLength(fragment.body, 'utf8'),
            line_count: fragment.lines.length,
            has_vars: fragment.hasVars ? 1 : 0,
            has_logic: fragment.hasLogic ? 1 : 0,
          }),
        )
        .onConflict(oc => oc.columns(['name', 'body_sha']).doNothing())
        .execute()
      const row = await trx
        .selectFrom('fragments')
        .select('id')
        .where('name', '=', fragment.name)
        .where('body_sha', '=', fragment.bodySha)
        .executeTakeFirstOrThrow()
      fragmentId = row.id
      known.set(key, fragmentId)

      for (const line of fragment.lines) {
        lineBatch.push(
          FragmentLineFields.parse({
            fragment_id: fragmentId,
            line_no: line.lineNo,
            text: line.text,
            text_sha: sha(line.text),
            normalized_sha: sha(normalizeLine(line.text)),
            is_template: line.text.includes('${') ? 1 : 0,
          }),
        )
      }
    }
    await trx
      .insertInto('fragment_versions')
      .values(FragmentVersionFields.parse({ source_id: source.id, fragment_id: fragmentId }))
      .onConflict(oc => oc.columns(['source_id', 'fragment_id']).doNothing())
      .execute()
  }

  for (let index = 0; index < lineBatch.length; index += LINE_BATCH) {
    await trx.insertInto('fragment_lines').values(lineBatch.slice(index, index + LINE_BATCH)).execute()
    lineRows += Math.min(LINE_BATCH, lineBatch.length - index)
  }
  return { lines: lineRows }
}

type Options = { all: boolean; refresh: boolean; versions: string[] | null; limit: number | null }

export function parseArgs(argv: string[]): Options {
  const options: Options = { all: false, refresh: false, versions: null, limit: null }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--all') options.all = true
    else if (arg === '--refresh') options.refresh = true
    else if (arg === '-v' || arg === '--versions') {
      const value = argv[(index += 1)]
      if (value === undefined) throw new Error(`${arg} needs a value`)
      options.versions = value.split(',').map(part => part.trim()).filter(Boolean)
    } else if (arg === '--limit') {
      const value = argv[(index += 1)]
      if (value === undefined) throw new Error('--limit needs a value')
      options.limit = Number.parseInt(value, 10)
    } else throw new Error(`unknown argument: ${arg}`)
  }
  return options
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2))
  ensureRepo(options.refresh)

  const published = publishedVersions()
  let targets: string[]
  if (options.versions !== null) {
    const unknown = options.versions.filter(version => !published.includes(version))
    if (unknown.length > 0) throw new Error(`not published upstream: ${unknown.join(', ')}`)
    targets = options.versions
  } else if (options.all) {
    targets = published
  } else {
    const captured = await capturedVersions()
    targets = published.filter(version => captured.has(version))
  }
  if (options.limit !== null) targets = targets.slice(-options.limit)
  if (targets.length === 0) throw new Error('no versions to ingest — published set and capture trees do not overlap')

  const { db, raw } = openDb(DB_PATH)
  raw.run(SCHEMA_SQL)
  assertSchema(raw)

  const known = new Map<string, number>()
  let sources = 0
  let lineRows = 0
  for (const version of targets) {
    const { commit, files } = readFragmentTree(version)
    const fragments = files.map(file => parseFragment(file.name, file.raw)).filter(f => f.body.trim().length > 0)
    // One transaction per version, as in the capture ingest: flat memory, and an interrupt costs one.
    const result = await db.transaction().execute(trx => insertVersion({ trx, version, commit, fragments, known }))
    lineRows += result.lines
    sources += 1
    if (sources % 25 === 0) process.stderr.write(`fragments: ${sources}/${targets.length} versions\n`)
  }

  // Same durability rule as the capture ingest: in-process counters are claims, a post-checkpoint read
  // from disk is evidence. This project has already lost 92% of an ingest to an unchecked WAL.
  raw.run('PRAGMA wal_checkpoint(TRUNCATE)')
  const persistedSources = await db
    .selectFrom('fragment_sources')
    .select(({ fn }) => fn.countAll<number>().as('n'))
    .executeTakeFirst()
  const persistedFragments = await db
    .selectFrom('fragments')
    .select(({ fn }) => fn.countAll<number>().as('n'))
    .executeTakeFirst()
  const persistedLines = await db
    .selectFrom('fragment_lines')
    .select(({ fn }) => fn.countAll<number>().as('n'))
    .executeTakeFirst()
  const links = await db
    .selectFrom('fragment_versions')
    .select(({ fn }) => fn.countAll<number>().as('n'))
    .executeTakeFirst()
  await db.destroy()

  process.stderr.write(
    `\nfragments: ${persistedSources?.n ?? 0} versions · ${persistedFragments?.n ?? 0} distinct strings · ` +
      `${links?.n ?? 0} version links · ${persistedLines?.n ?? 0} fragment lines\n`,
  )
  if ((persistedSources?.n ?? 0) < targets.length) {
    throw new Error(
      `ingested ${targets.length} versions but only ${persistedSources?.n ?? 0} persisted — the database did not durably accept the run`,
    )
  }
}

if (import.meta.main) await main()
