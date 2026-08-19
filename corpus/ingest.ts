#!/usr/bin/env bun
// Ingest the capture corpus into the research database.
//
// Deterministic and idempotent: every column is mechanically derived from the capture file, so a re-run
// after a schema change reproduces the same rows, and re-ingesting a capture replaces its lines rather
// than duplicating them. The corpus is doubling as interactive captures land, so ingest has to be a
// no-thought operation rather than a migration.
//
// Frontmatter is validated by the project's own `RunRecord` schema via `parseCapture` rather than a
// second parser, so the capture writer and the ingester cannot disagree about the contract.

import { settings } from '../src/settings.ts'
import { readdir } from 'node:fs/promises'
import { basename, join, relative } from 'node:path'
import { createHash } from 'node:crypto'
import type { Transaction } from 'kysely'
import { z } from 'zod'
import { parseCapture, type CaptureFile } from '../src/markdown.ts'
import {
  openDb,
  assertSchema,
  SCHEMA_SQL,
  REBUILD_FTS_SQL,
  ProfileFields,
  CaptureFields,
  LineTextFields,
  LineFields,
  type ProfileInsert,
  type CaptureInsert,
  type LineTextInsert,
  type LineInsert,
  type DB,
} from './schema.ts'

const DB_PATH = settings.corpusDb
/** Inserts are batched: one statement per row over 590k rows is dominated by statement overhead. */
const LINE_BATCH = 500
/** Capture tree -> entrypoint. The two entrypoints compose different prompts and must never be mixed. */
const TREES: Record<string, string> = { [settings.sdkTree.replace(/^\.\//, '')]: 'sdk-cli', [settings.cliTree.replace(/^\.\//, '')]: 'cli' }
const EXCLUDED_DIR = '_excluded'

/** Optional npm publish dates so temporal queries work offline: `{ "2.1.229": "2026-08-12", … }`. */
const VersionDates = z.record(z.string(), z.string())

/** The corpus join key. Exported so the external-fragment ingest hashes by the same function —
 * two corpora that compute their shas separately would join on a coincidence, not an identity. */
export const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')

/** `2.1.9` must sort below `2.1.229`; a text sort gets that wrong, so ordering needs an integer key. */
export function versionSort(version: string): number {
  const [major = 0, minor = 0, patch = 0] = version.split('.').map(part => Number.parseInt(part, 10) || 0)
  return major * 100_000_000 + minor * 10_000 + patch
}

/**
 * Mask spans that vary by machine, model or day, so lines differing only in environment collapse to one
 * normalized hash. Without this the same `Environment` block counts as new content on every release that
 * ships a new model id — the noise that made three releases each look like they added ten new sections.
 */
export function normalizeLine(text: string): string {
  return text
    .replace(/\/(?:tmp|home|Users|var)\/[^\s`'")]*/g, '<PATH>')
    .replace(/claude-[a-z]+-[\w.-]+/g, '<MODEL_ID>')
    .replace(/\b(?:Opus|Sonnet|Haiku|Fable|Mythos)\s+\d+(?:\.\d+)?\b/g, '<MODEL>')
    .replace(/\b\d+\.\d+\.\d+[\w.]*\b/g, '<VERSION>')
    .replace(/\b\d{4}-\d{2}-\d{2}\b|\b\d{1,2}\/\d{1,2}\/\d{4}\b/g, '<DATE>')
    .replace(
      /\b(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{4}\b/g,
      '<MONTH>',
    )
    .replace(/Linux\s+[\w.+-]+/g, 'Linux <KERNEL>')
    .trim()
}

/**
 * The mechanically-derived subset of `line_texts`, picked from the table schema rather than restated —
 * so a column's type can only be declared in one place, and `0 | 1` bit columns stay bits here too.
 */
export const LineFactFields = LineTextFields.pick({
  is_heading: true,
  heading_depth: true,
  is_bullet: true,
  is_code_fence: true,
  has_important: true,
  caps_ratio: true,
  ends_with_period: true,
  em_dash_count: true,
  has_prohibition: true,
})
export type LineFacts = z.infer<typeof LineFactFields>

/**
 * Form signals — cheap, mechanical, and the only route to register and authorship questions. Emphasis
 * density found the four stacked `IMPORTANT` brevity rules in 1.0.0; `ends_with_period` is what exposed
 * the two delegation bans as pasted-in hotfixes rather than authored sections.
 */
export function lineFacts(text: string): LineFacts {
  const trimmed = text.trim()
  const heading = /^(#+)\s/.exec(trimmed)
  const letters = trimmed.replace(/[^a-zA-Z]/g, '')
  const upper = trimmed.replace(/[^A-Z]/g, '')
  return {
    is_heading: heading ? 1 : 0,
    heading_depth: heading ? (heading[1]?.length ?? null) : null,
    is_bullet: /^[-*]\s|^\d+\.\s/.test(trimmed) ? 1 : 0,
    is_code_fence: trimmed.startsWith('```') ? 1 : 0,
    has_important: /\bIMPORTANT\b/.test(trimmed) ? 1 : 0,
    caps_ratio: letters.length === 0 ? 0 : upper.length / letters.length,
    ends_with_period: /[.!?:]$/.test(trimmed) ? 1 : 0,
    em_dash_count: (trimmed.match(/—/g) ?? []).length,
    has_prohibition: /\b(?:do not|don't|never|avoid|must not|shouldn't)\b/i.test(trimmed) ? 1 : 0,
  }
}

/** Shape mirrors `ProfileFields`; the schema validates it before insert. */
export type DetectedProfile = ProfileInsert

/**
 * Capture conditions, inferred from the capture itself. The capture tool does not record these yet, so
 * they come from tells: scratch-path markers for isolation, the kernel string for the container, and the
 * presence of post-rework frontmatter as a proxy for the flag freeze. This is a backfill measure — new
 * captures should emit the profile directly, because inference cannot recover what left no trace.
 */
export function detectProfile(body: string, hasBlockBytes: boolean): DetectedProfile {
  const kernel = /OS Version:\s*(.+)/.exec(body)?.[1]?.trim() ?? null
  const container = kernel === null ? null : /linuxkit/i.test(kernel) ? 'docker' : 'host'
  // Only decidable when the prompt quotes a home-relative path at all; early prompts never do.
  const home_isolated = /\/(?:home|Users)\//.test(body) ? (/system-prompt-capture-home/.test(body) ? 1 : 0) : null
  const cwd_isolated = /(?:Primary working|Working) directory/.test(body)
    ? /system-prompt-capture-workspace/.test(body)
      ? 1
      : 0
    : null
  const flags_frozen = hasBlockBytes ? 1 : 0
  return {
    profile_sha: sha([container, kernel, home_isolated, cwd_isolated, flags_frozen].join('|')).slice(0, 16),
    container,
    kernel,
    home_isolated,
    cwd_isolated,
    flags_frozen,
    account_connectors: null,
    notes: 'inferred at ingest; capture tool should emit this directly',
  }
}

/**
 * Tool descriptions, as the CLI sends them. This is the majority instruction channel — ~72 KB against
 * ~9 KB of system prompt — and the sidecar is the only record of it.
 */
const ToolDefs = z.array(z.object({ name: z.string().min(1), description: z.string() }).loose())

/**
 * `WaitForMcpServers` is not deterministic: it appears in 11 of 4,760 sidecars, 10 of them for a single
 * model at scattered versions — the signature of an MCP startup race against capture order, not of a
 * version-gated feature. Ingested, it would look like a tool that vanishes and returns at random
 * versions, and `absent`/`versions` would report that race as a finding.
 */
const NONDETERMINISTIC_TOOLS = new Set(['WaitForMcpServers'])

/** A non-blank line with its section already assigned; `lineNo` is its 1-based position in the document. */
type SectionedLine = { text: string; section: string | null; lineNo: number }

/**
 * Insert one capture's lines. Shared by both surfaces: a prompt sections by markdown heading and a tool
 * sidecar sections by tool name, but everything downstream — dedup, form facts, block runs, FTS — is
 * identical, and `absent`/`versions` work over tool lines without knowing they are tool lines.
 */
async function insertLines(params: {
  trx: Transaction<DB>
  captureId: number
  entries: SectionedLine[]
  totalLines: number
  seen: Set<string>
}): Promise<number> {
  const { trx, captureId, entries, totalLines, seen } = params
  const textBatch: LineTextInsert[] = []
  const lineBatch: LineInsert[] = []
  let blockNo = 0
  let ordinal = 0
  let previousSection: string | null | undefined
  let previousLineNo = -1

  for (const entry of entries) {
    // A block is a run of consecutive non-blank lines, so a gap in line numbers opens a new one.
    if (entry.lineNo !== previousLineNo + 1) blockNo += 1
    previousLineNo = entry.lineNo
    if (entry.section !== previousSection) ordinal = 0
    previousSection = entry.section
    ordinal += 1

    const textSha = sha(entry.text)
    if (!seen.has(textSha)) {
      const normalized = normalizeLine(entry.text)
      textBatch.push({
        text_sha: textSha,
        text: entry.text,
        normalized,
        normalized_sha: sha(normalized),
        byte_len: Buffer.byteLength(entry.text, 'utf8'),
        word_count: entry.text.trim().split(/\s+/).filter(Boolean).length,
        ...lineFacts(entry.text),
      })
      seen.add(textSha)
    }
    lineBatch.push({
      capture_id: captureId,
      text_sha: textSha,
      line_no: entry.lineNo,
      block_no: blockNo,
      section: entry.section,
      ordinal_in_section: ordinal,
      relative_pos: entry.lineNo / totalLines,
    })
  }

  // line_texts first: `lines.text_sha` has a foreign key onto it.
  for (let i = 0; i < textBatch.length; i += LINE_BATCH) {
    await trx
      .insertInto('line_texts')
      .values(textBatch.slice(i, i + LINE_BATCH))
      .onConflict(oc => oc.column('text_sha').doNothing())
      .execute()
  }
  for (let i = 0; i < lineBatch.length; i += LINE_BATCH) {
    await trx.insertInto('lines').values(lineBatch.slice(i, i + LINE_BATCH)).execute()
  }
  return lineBatch.length
}

/** Non-blank prompt lines, each tagged with the nearest preceding markdown heading. */
export function sectionPrompt(lines: string[]): SectionedLine[] {
  const entries: SectionedLine[] = []
  let section: string | null = null
  for (const [index, text] of lines.entries()) {
    if (text.trim().length === 0) continue
    if (lineFacts(text).is_heading === 1) section = text.replace(/^#+\s*/, '').trim()
    entries.push({ text, section, lineNo: index + 1 })
  }
  return entries
}

/**
 * Tool descriptions line-split, each line sectioned by its tool name — not one blob per tool. The
 * per-model variants differ by single lines (Opus 5's `Bash` is 16 lines where every sibling's is 118), so
 * blob granularity would collapse the difference back to sha-inequality, which the sidecar already gives.
 * Line-split is what makes "which models' Bash lacks the output-visibility warning" a query.
 */
export function sectionTools(tools: z.infer<typeof ToolDefs>): { entries: SectionedLine[]; text: string } {
  const entries: SectionedLine[] = []
  const document: string[] = []
  for (const tool of tools) {
    if (NONDETERMINISTIC_TOOLS.has(tool.name)) continue
    for (const text of tool.description.split('\n')) {
      document.push(text)
      if (text.trim().length > 0) entries.push({ text, section: tool.name, lineNo: document.length })
    }
  }
  return { entries, text: document.join('\n') }
}

type ParsedCapture = { path: string; model: string; body: string; record: CaptureFile['record'] }

async function main(): Promise<void> {
  const { db, raw } = openDb(DB_PATH)
  raw.run(SCHEMA_SQL)
  // `CREATE TABLE IF NOT EXISTS` is a no-op against a database written by an older declaration, which
  // would then take inserts for columns that no longer mean what the schema says. Fail loudly instead.
  assertSchema(raw)

  const datesFile = Bun.file(settings.versionsJson)
  const dates = (await datesFile.exists()) ? VersionDates.parse(await datesFile.json()) : {}

  // Kysely for every write: the DB type then guards column names and types at compile time, so a schema
  // change is a build error rather than a silent runtime break. Measured against raw prepared statements
  // it costs ~0.6s over 589k rows on a 16s ingest — noise, and worth it for the type safety.

  const seenText = new Set<string>()
  let captureCount = 0
  let lineRows = 0
  let skipped = 0

  for (const [tree, treeEntrypoint] of Object.entries(TREES)) {
    let versionDirs: string[]
    try {
      versionDirs = (await readdir(tree, { withFileTypes: true }))
        .filter(entry => entry.isDirectory() && entry.name !== EXCLUDED_DIR)
        .map(entry => entry.name)
    } catch {
      continue // tree absent — interactive captures may not exist yet
    }

    for (const version of versionDirs) {
      const parsed: ParsedCapture[] = []
      for (const file of await readdir(join(tree, version))) {
        if (!file.endsWith('.md')) continue
        const path = join(tree, version, file)
        try {
          const { record, promptText } = parseCapture(await Bun.file(path).text())
          parsed.push({ path, model: basename(file, '.md'), body: promptText, record })
        } catch {
          skipped += 1
        }
      }

      // One transaction per version directory: memory stays flat and an interrupt loses one version.
      await db.transaction().execute(async trx => {
        for (const { path, body, record } of parsed) {
          // Parse before insert: the zod schemas carry constraints SQLite cannot (sha length, enum
          // membership, caps_ratio range), so a derivation bug fails here with a field name rather than
          // silently storing nonsense that a later query treats as evidence.
          const profile = ProfileFields.parse(detectProfile(body, record.systemBlockBytes !== null))
          await trx
            .insertInto('profiles')
            .values(profile)
            .onConflict(oc => oc.column('profile_sha').doNothing())
            .execute()
          const profileRow = await trx
            .selectFrom('profiles')
            .select('id')
            .where('profile_sha', '=', profile.profile_sha)
            .executeTakeFirstOrThrow()

          const lines = body.split('\n')
          const captureRow = await trx
            .insertInto('captures')
            .values(
              CaptureFields.parse({
              source_path: relative('.', path),
              version: record.cliVersion,
              version_sort: versionSort(record.cliVersion),
              published_at: dates[record.cliVersion] ?? null,
              requested_model: record.requestedModel,
              model_id: record.modelId,
              served_model: record.servedModel,
              entrypoint: record.ccEntrypoint ?? treeEntrypoint,
              surface: 'system',
              profile_id: profileRow.id,
              capture_date: record.captureDate,
              cc_version: record.ccVersion,
              prompt_bytes: record.promptBytes,
              prompt_sha256: record.promptSha256,
              tools_sha256: record.toolsSha256,
              tool_count: record.toolCount,
              upstream_status: record.upstreamStatus,
              status: record.status,
              exclusion_reason: record.exclusionReason,
              line_count: lines.length,
              }),
            )
            .onConflict(oc =>
              oc.columns(['version', 'requested_model', 'surface', 'entrypoint', 'profile_id']).doUpdateSet(eb => ({
                source_path: eb.ref('excluded.source_path'),
                prompt_bytes: eb.ref('excluded.prompt_bytes'),
                prompt_sha256: eb.ref('excluded.prompt_sha256'),
                capture_date: eb.ref('excluded.capture_date'),
                tools_sha256: eb.ref('excluded.tools_sha256'),
                tool_count: eb.ref('excluded.tool_count'),
                line_count: eb.ref('excluded.line_count'),
              })),
            )
            .returning('id')
            .executeTakeFirstOrThrow()

          await trx.deleteFrom('lines').where('capture_id', '=', captureRow.id).execute()
          lineRows += await insertLines({
            trx,
            captureId: captureRow.id,
            entries: sectionPrompt(lines),
            totalLines: lines.length,
            seen: seenText,
          })
          captureCount += 1

          // The tool surface, from the sidecar written beside the prompt. Same profile, same record: the
          // two surfaces of one observation, distinguished only by `surface`.
          const sidecar = Bun.file(path.replace(/\.md$/, '.tools.json'))
          if (!(await sidecar.exists())) continue
          let tools: z.infer<typeof ToolDefs>
          try {
            tools = ToolDefs.parse(await sidecar.json())
          } catch {
            skipped += 1
            continue
          }

          const { entries, text } = sectionTools(tools)
          const toolLines = text.split('\n')
          const toolRow = await trx
            .insertInto('captures')
            .values(
              CaptureFields.parse({
                source_path: relative('.', sidecar.name ?? path),
                version: record.cliVersion,
                version_sort: versionSort(record.cliVersion),
                published_at: dates[record.cliVersion] ?? null,
                requested_model: record.requestedModel,
                model_id: record.modelId,
                served_model: record.servedModel,
                entrypoint: record.ccEntrypoint ?? treeEntrypoint,
                surface: 'tool',
                profile_id: profileRow.id,
                capture_date: record.captureDate,
                cc_version: record.ccVersion,
                // The text on THIS surface, not the prompt's: bytes and hash describe the descriptions.
                prompt_bytes: Buffer.byteLength(text, 'utf8'),
                prompt_sha256: sha(text),
                tools_sha256: record.toolsSha256,
                tool_count: tools.length,
                upstream_status: record.upstreamStatus,
                status: record.status,
                exclusion_reason: record.exclusionReason,
                line_count: toolLines.length,
              }),
            )
            .onConflict(oc =>
              oc.columns(['version', 'requested_model', 'surface', 'entrypoint', 'profile_id']).doUpdateSet(eb => ({
                source_path: eb.ref('excluded.source_path'),
                prompt_bytes: eb.ref('excluded.prompt_bytes'),
                prompt_sha256: eb.ref('excluded.prompt_sha256'),
                capture_date: eb.ref('excluded.capture_date'),
                tools_sha256: eb.ref('excluded.tools_sha256'),
                tool_count: eb.ref('excluded.tool_count'),
                line_count: eb.ref('excluded.line_count'),
              })),
            )
            .returning('id')
            .executeTakeFirstOrThrow()

          await trx.deleteFrom('lines').where('capture_id', '=', toolRow.id).execute()
          lineRows += await insertLines({
            trx,
            captureId: toolRow.id,
            entries,
            totalLines: toolLines.length,
            seen: seenText,
          })
          captureCount += 1
        }
      })
    }
    process.stderr.write(`ingest: ${tree} → ${captureCount} captures, ${lineRows} line rows\n`)
  }

  raw.run(REBUILD_FTS_SQL)

  // Checkpoint before closing, and verify from disk rather than from the in-process counters.
  //
  // WHY: `synchronous = NORMAL` lets commits sit in the WAL, and closing the handle does not reliably
  // fold them into the database file. This silently lost 92% of an ingest — the run reported 9,520
  // captures, and 400 survived the process exit. In-process counters are claims about what was executed;
  // only a post-checkpoint read is evidence of what persisted, so the summary now reports the latter and
  // fails loudly when they disagree.
  raw.run('PRAGMA wal_checkpoint(TRUNCATE)')

  const persisted = await db
    .selectFrom('captures')
    .select(({ fn }) => fn.countAll<number>().as('n'))
    .executeTakeFirst()
  const lines = await db
    .selectFrom('lines')
    .select(({ fn }) => fn.countAll<number>().as('n'))
    .executeTakeFirst()
  const texts = await db
    .selectFrom('line_texts')
    .select(({ fn }) => fn.countAll<number>().as('n'))
    .executeTakeFirst()
  const profiles = await db
    .selectFrom('profiles')
    .select(({ fn }) => fn.countAll<number>().as('n'))
    .executeTakeFirst()

  process.stderr.write(
    `\ningest: ${persisted?.n ?? 0} captures · ${lines?.n ?? 0} line rows · ${texts?.n ?? 0} distinct texts · ` +
      `${profiles?.n ?? 0} profiles${skipped > 0 ? ` · ${skipped} unparseable skipped` : ''}\n`,
  )
  await db.destroy()

  if ((persisted?.n ?? 0) !== captureCount || (lines?.n ?? 0) !== lineRows) {
    throw new Error(
      `ingest wrote ${captureCount} captures / ${lineRows} lines but ${persisted?.n ?? 0} / ${lines?.n ?? 0} ` +
        `persisted — the database did not durably accept the run`,
    )
  }
}

if (import.meta.main) await main()
