// Research database schema — an index over the capture corpus, never a replacement for it.
//
// SINGLE SOURCE OF TRUTH: each table's columns are declared once as a zod schema. Kysely's table types
// are derived from those schemas with `z.infer`, so the query builder and the runtime validator cannot
// disagree, and `assertSchema()` checks the on-disk SQLite columns against the same declaration — which
// catches the one failure a typed query builder cannot: a `research.db` written by an older schema.
//
// SHAPE: one row per line per capture (`lines`), with the text stored once in `line_texts` and referenced
// by hash. Measured on the real corpus: 589,673 line occurrences contain only 549 distinct texts. Storing
// text per occurrence would make FTS return ~1,000 identical rows per hit and multiply any future
// embedding cost by the same factor, so text is deduped while occurrences stay fully enumerated.
//
// THEORY-NEUTRAL BY CONSTRUCTION: every column is mechanically derived at ingest. No column encodes an
// interpretation, so a new hypothesis never requires re-ingesting or re-labelling. Semantic labels, if
// they ever earn their place, attach to `line_texts.text_sha` — 549 rows that barely grow as the corpus
// grows — rather than to captures.

import { Database } from 'bun:sqlite'
import {
  CompiledQuery,
  Kysely,
  SqliteAdapter,
  SqliteIntrospector,
  SqliteQueryCompiler,
  type DatabaseConnection,
  type Dialect,
  type Driver,
  type Generated,
  type QueryResult,
} from 'kysely'
import { z } from 'zod'

const Bit = z.union([z.literal(0), z.literal(1)])

/** Distinct capture conditions. A settings change mints a new row, so comparability is a join key. */
export const ProfileFields = z.object({
  profile_sha: z.string().length(16),
  container: z.enum(['docker', 'host']).nullable(),
  kernel: z.string().nullable(),
  /** 1 when the prompt shows no trace of the real home directory; null when undecidable. */
  home_isolated: Bit.nullable(),
  /** 1 when the working directory was the fixed empty scratch dir. */
  cwd_isolated: Bit.nullable(),
  /** 1 when runtime feature flags were frozen, so no flag-gated section could appear. */
  flags_frozen: Bit.nullable(),
  /** 1 when account-level MCP connector tools were present in the request. */
  account_connectors: Bit.nullable(),
  notes: z.string().nullable(),
})
export type ProfileInsert = z.infer<typeof ProfileFields>

/** One capture file: a single (version × model × entrypoint × profile) observation. */
export const CaptureFields = z.object({
  /** Relative path of the source file — the evidence this row indexes. */
  source_path: z.string().min(1),
  version: z.string().min(1),
  /** Integer sort key; `2.1.9` must order below `2.1.229`, which a text sort gets wrong. */
  version_sort: z.number().int().positive(),
  /** `YYYY-MM-DD` from npm. Constrained because a temporal query treats whatever is here as a date. */
  published_at: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .nullable(),
  requested_model: z.string().min(1),
  model_id: z.string().nullable(),
  served_model: z.string().nullable(),
  /** How the session started: `cli` (interactive TUI) or `sdk-cli` (`-p`). */
  entrypoint: z.string().nullable(),
  /**
   * Which channel the text arrived on. Orthogonal to entrypoint: an interactive session has both a
   * system prompt AND tool descriptions, so collapsing the two into one column could not express
   * "interactive tools".
   *
   * Only `system` is ingested today. BEFORE INGESTING `tool`: the tool list is not fully deterministic
   * across interactive captures — `WaitForMcpServers` appears or not depending on a startup race, not on
   * the CLI version. Ingested naively it becomes a text that vanishes and returns at random versions, and
   * `absent`/`versions` will report a hole that is a race condition. Exclude it at ingest, or mark its
   * `text_sha` transient, before trusting any tool-surface finding.
   */
  surface: z.enum(['system', 'tool', 'reminder', 'append', 'claude_md']),
  /**
   * Capture conditions that affect the composed bytes. Captures are comparable only within one profile:
   * measured deltas are 2.3KB for HOME isolation, 279B for the flag freeze, up to 25KB for a non-empty
   * cwd. Cross-profile comparison has already produced one false finding in this project.
   */
  profile_id: z.number().int().positive(),
  capture_date: z.string().nullable(),
  cc_version: z.string().nullable(),
  prompt_bytes: z.number().int().nonnegative(),
  prompt_sha256: z.string().length(64).nullable(),
  tools_sha256: z.string().length(64).nullable(),
  tool_count: z.number().int().nonnegative().nullable(),
  upstream_status: z.number().int().nonnegative().nullable(),
  status: z.enum(['captured', 'excluded']),
  exclusion_reason: z.string().nullable(),
  line_count: z.number().int().nonnegative(),
})
export type CaptureInsert = z.infer<typeof CaptureFields>

/** Distinct line text, stored once. FTS indexes this table, so search results are already deduped. */
export const LineTextFields = z.object({
  text_sha: z.string().length(64),
  text: z.string(),
  /** Volatile spans (paths, model names, dates, kernel) masked, so environment noise collapses. */
  normalized: z.string(),
  normalized_sha: z.string().length(64),
  byte_len: z.number().int().positive(),
  word_count: z.number().int().nonnegative(),
  // form signals — cheap, mechanical, and the only route to register and authorship questions
  is_heading: Bit,
  heading_depth: z.number().int().positive().nullable(),
  is_bullet: Bit,
  is_code_fence: Bit,
  has_important: Bit,
  /** Uppercase letters as a share of letters — emphasis without reading. */
  caps_ratio: z.number().min(0).max(1),
  ends_with_period: Bit,
  em_dash_count: z.number().int().nonnegative(),
  /** do not / don't / never / avoid / must not — a prohibition is a correction in disguise. */
  has_prohibition: Bit,
})
export type LineTextInsert = z.infer<typeof LineTextFields>

/** The monster table: one row per line per capture. Position columns are theory-neutral signal. */
export const LineFields = z.object({
  capture_id: z.number().int().positive(),
  text_sha: z.string().length(64),
  line_no: z.number().int().positive(),
  /** Index of the blank-line-delimited block this line belongs to. */
  block_no: z.number().int().positive(),
  /** Nearest preceding heading, or null above the first heading. */
  section: z.string().nullable(),
  ordinal_in_section: z.number().int().positive(),
  /** line_no / line_count — catches "this rule moved to the end of the prompt". */
  relative_pos: z.number().min(0).max(1),
})
export type LineInsert = z.infer<typeof LineFields>

/**
 * EXTERNAL CLAIMS, NOT EVIDENCE.
 *
 * The three tables below index a *published* corpus of Claude Code prompt strings extracted statically
 * from the compiled bundle (Piebald-AI/claude-code-system-prompts, MIT). Nothing here is an observation:
 * a row means "this repo published this string at this version", not "the CLI sent this to anyone". The
 * whole point of ingesting it is to ask which of its claims the wire corpus confirms — so the two must
 * never share a table.
 *
 * Concretely, `fragment_lines` carries its own text and shas rather than a foreign key onto `line_texts`.
 * A FK would be tidier and would be wrong: `line_texts` is the set of texts observed on the wire, FTS is
 * built over it, and quietly seeding it with never-sent strings would make every existing search return
 * unobserved text as though it had been captured. Shas are computed by the same functions on both sides,
 * so joining on sha equality costs nothing and keeps the corpora separable.
 *
 * NO VERDICT COLUMNS. Whether a fragment is "confirmed" depends on the matcher and the comparison set,
 * which are exactly the things worth changing later. Verdicts are computed in `corpus/validate.ts` and
 * printed; the tables stay mechanically derived, like every other table here.
 */

/** One snapshot of the published corpus: a repo commit that claims to represent a CLI version. */
export const FragmentSourceFields = z.object({
  repo: z.string().min(1),
  commit_sha: z.string().length(40),
  /** The CLI version the snapshot claims — their tag, not a measurement of ours. */
  version: z.string().min(1),
  version_sort: z.number().int().positive(),
  fragment_count: z.number().int().nonnegative(),
  ingested_at: z.string(),
})
export type FragmentSourceInsert = z.infer<typeof FragmentSourceFields>

/**
 * A distinct published string, deduped by body across every version that ships it — the same collapse
 * `line_texts` performs for the wire corpus, and for the same reason: 255 snapshots x ~620 files is
 * ~158k file instances over a few thousand distinct bodies, and storing per instance would multiply
 * every downstream count by how long a string happened to survive.
 */
export const FragmentFields = z.object({
  body_sha: z.string().length(64),
  /** Their filename, which is their only stable identifier for a string. */
  name: z.string().min(1),
  /** Filename prefix: what kind of prompt they claim it is. */
  category: z.enum(['system-prompt', 'system-reminder', 'agent', 'tool', 'skill', 'data', 'other']),
  /** `ccVersion` from the file's own frontmatter — their claim about when the string last changed. */
  declared_version: z.string().nullable(),
  byte_len: z.number().int().nonnegative(),
  line_count: z.number().int().nonnegative(),
  /** 1 when the body contains a `${...}` interpolation, so it is a template rather than text. */
  has_vars: Bit,
  /**
   * 1 when an interpolation contains a ternary, call or boolean operator. Such a fragment cannot be
   * concatenated into a prompt at all — it has to be *evaluated* against runtime state that the
   * published corpus does not carry. Measured at 2.1.223: 116 of 621 strings.
   */
  has_logic: Bit,
})
export type FragmentInsert = z.infer<typeof FragmentFields>

/** Which snapshots ship a given string. The join that makes "when did they first publish X" a query. */
export const FragmentVersionFields = z.object({
  source_id: z.number().int().positive(),
  fragment_id: z.number().int().positive(),
})
export type FragmentVersionInsert = z.infer<typeof FragmentVersionFields>

/**
 * One line of a published string, sha'd by the same functions as `lines` so the two corpora join on
 * sha equality. `is_template` marks the lines that cannot match verbatim by construction, which keeps
 * an unmatched template line from being counted as a failed prediction.
 */
export const FragmentLineFields = z.object({
  fragment_id: z.number().int().positive(),
  line_no: z.number().int().positive(),
  text: z.string(),
  text_sha: z.string().length(64),
  normalized_sha: z.string().length(64),
  is_template: Bit,
})
export type FragmentLineInsert = z.infer<typeof FragmentLineFields>

/**
 * Kysely table types: the zod field shape plus the columns SQLite supplies. `rowid` is declared on
 * `line_texts` because the FTS index joins on it, and `Generated` marks everything the database fills in.
 */
export type DB = {
  profiles: ProfileInsert & { id: Generated<number> }
  captures: CaptureInsert & { id: Generated<number> }
  line_texts: LineTextInsert & { rowid: Generated<number> }
  lines: LineInsert & { id: Generated<number> }
  fragment_sources: FragmentSourceInsert & { id: Generated<number> }
  fragments: FragmentInsert & { id: Generated<number> }
  fragment_versions: FragmentVersionInsert
  fragment_lines: FragmentLineInsert & { id: Generated<number> }
  /** FTS5 external-content view over `line_texts`. Typed so searches stay in the query builder. */
  line_fts: { rowid: Generated<number>; text: string; normalized: string }
}

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS profiles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  profile_sha TEXT NOT NULL UNIQUE,
  container TEXT, kernel TEXT,
  home_isolated INTEGER, cwd_isolated INTEGER, flags_frozen INTEGER, account_connectors INTEGER,
  notes TEXT
);

CREATE TABLE IF NOT EXISTS captures (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_path TEXT NOT NULL,
  version TEXT NOT NULL,
  version_sort INTEGER NOT NULL,
  published_at TEXT,
  requested_model TEXT NOT NULL,
  model_id TEXT, served_model TEXT,
  entrypoint TEXT,
  surface TEXT NOT NULL,
  profile_id INTEGER NOT NULL REFERENCES profiles(id),
  capture_date TEXT, cc_version TEXT,
  prompt_bytes INTEGER NOT NULL,
  prompt_sha256 TEXT,
  tools_sha256 TEXT, tool_count INTEGER,
  upstream_status INTEGER,
  status TEXT NOT NULL,
  exclusion_reason TEXT,
  line_count INTEGER NOT NULL,
  -- identity of an observation; without this a re-ingest or concurrent sweep silently duplicates rows
  UNIQUE (version, requested_model, surface, entrypoint, profile_id)
);
CREATE INDEX IF NOT EXISTS captures_sort ON captures(version_sort, requested_model);
CREATE INDEX IF NOT EXISTS captures_model ON captures(requested_model, version_sort);

CREATE TABLE IF NOT EXISTS line_texts (
  text_sha TEXT PRIMARY KEY,
  text TEXT NOT NULL,
  normalized TEXT NOT NULL,
  normalized_sha TEXT NOT NULL,
  byte_len INTEGER NOT NULL,
  word_count INTEGER NOT NULL,
  is_heading INTEGER NOT NULL, heading_depth INTEGER,
  is_bullet INTEGER NOT NULL, is_code_fence INTEGER NOT NULL,
  has_important INTEGER NOT NULL, caps_ratio REAL NOT NULL,
  ends_with_period INTEGER NOT NULL, em_dash_count INTEGER NOT NULL,
  has_prohibition INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS line_texts_norm ON line_texts(normalized_sha);
CREATE INDEX IF NOT EXISTS line_texts_prohibition ON line_texts(has_prohibition) WHERE has_prohibition = 1;

CREATE TABLE IF NOT EXISTS lines (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  capture_id INTEGER NOT NULL REFERENCES captures(id) ON DELETE CASCADE,
  text_sha TEXT NOT NULL REFERENCES line_texts(text_sha),
  line_no INTEGER NOT NULL,
  block_no INTEGER NOT NULL,
  section TEXT,
  ordinal_in_section INTEGER NOT NULL,
  relative_pos REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS lines_capture ON lines(capture_id, line_no);
CREATE INDEX IF NOT EXISTS lines_text ON lines(text_sha);
CREATE INDEX IF NOT EXISTS lines_section ON lines(section);

-- Published-corpus tables. Deliberately FK-free onto line_texts: see the schema note above.
CREATE TABLE IF NOT EXISTS fragment_sources (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repo TEXT NOT NULL,
  commit_sha TEXT NOT NULL,
  version TEXT NOT NULL,
  version_sort INTEGER NOT NULL,
  fragment_count INTEGER NOT NULL,
  ingested_at TEXT NOT NULL,
  UNIQUE (repo, version)
);

CREATE TABLE IF NOT EXISTS fragments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  body_sha TEXT NOT NULL,
  name TEXT NOT NULL,
  category TEXT NOT NULL,
  declared_version TEXT,
  byte_len INTEGER NOT NULL,
  line_count INTEGER NOT NULL,
  has_vars INTEGER NOT NULL,
  has_logic INTEGER NOT NULL,
  -- a renamed file with identical bytes is a different claim about identity, so name participates
  UNIQUE (name, body_sha)
);
CREATE INDEX IF NOT EXISTS fragments_category ON fragments(category);

CREATE TABLE IF NOT EXISTS fragment_versions (
  source_id INTEGER NOT NULL REFERENCES fragment_sources(id) ON DELETE CASCADE,
  fragment_id INTEGER NOT NULL REFERENCES fragments(id) ON DELETE CASCADE,
  PRIMARY KEY (source_id, fragment_id)
);
CREATE INDEX IF NOT EXISTS fragment_versions_fragment ON fragment_versions(fragment_id);

CREATE TABLE IF NOT EXISTS fragment_lines (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  fragment_id INTEGER NOT NULL REFERENCES fragments(id) ON DELETE CASCADE,
  line_no INTEGER NOT NULL,
  text TEXT NOT NULL,
  text_sha TEXT NOT NULL,
  normalized_sha TEXT NOT NULL,
  is_template INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS fragment_lines_fragment ON fragment_lines(fragment_id);
-- the two join keys onto the wire corpus
CREATE INDEX IF NOT EXISTS fragment_lines_text ON fragment_lines(text_sha);
CREATE INDEX IF NOT EXISTS fragment_lines_norm ON fragment_lines(normalized_sha);

-- FTS over DISTINCT text only. Indexing all 589k occurrences would return ~1,000 identical rows per hit;
-- external-content mode keeps the index in sync with line_texts without a second copy of the text.
CREATE VIRTUAL TABLE IF NOT EXISTS line_fts USING fts5(
  text, normalized,
  content='line_texts', content_rowid='rowid', tokenize='unicode61'
);
`

/** Ingest is batch, so syncing FTS once at the end beats per-row triggers. */
export const REBUILD_FTS_SQL = `INSERT INTO line_fts(line_fts) VALUES('rebuild');`

const ColumnInfo = z.object({ name: z.string() })

/**
 * Guard against schema drift. A typed query builder proves the code agrees with the *declared* types; it
 * cannot notice that `research.db` on disk was written by an older declaration. Reading `table_info` and
 * comparing it to the zod schemas closes that gap with a clear error instead of a confusing failure.
 */
export function assertSchema(raw: Database): void {
  const expected: [string, string[]][] = [
    ['profiles', ['id', ...Object.keys(ProfileFields.shape)]],
    ['captures', ['id', ...Object.keys(CaptureFields.shape)]],
    ['line_texts', Object.keys(LineTextFields.shape)],
    ['lines', ['id', ...Object.keys(LineFields.shape)]],
    ['fragment_sources', ['id', ...Object.keys(FragmentSourceFields.shape)]],
    ['fragments', ['id', ...Object.keys(FragmentFields.shape)]],
    ['fragment_versions', Object.keys(FragmentVersionFields.shape)],
    ['fragment_lines', ['id', ...Object.keys(FragmentLineFields.shape)]],
  ]
  for (const [table, columns] of expected) {
    const actual = z
      .array(ColumnInfo)
      .parse(raw.query(`PRAGMA table_info(${table})`).all())
      .map(row => row.name)
    const missing = columns.filter(column => !actual.includes(column))
    const extra = actual.filter(column => !columns.includes(column))
    if (missing.length > 0 || extra.length > 0) {
      const parts = [
        missing.length > 0 ? `missing [${missing.join(', ')}]` : '',
        extra.length > 0 ? `unexpected [${extra.join(', ')}]` : '',
      ].filter(Boolean)
      throw new Error(
        `schema drift in "${table}": ${parts.join(' ')} — delete corpus/research.db and re-ingest`,
      )
    }
  }
}


/**
 * Bun's `bun:sqlite` behind Kysely, on Kysely's own SQLite adapter/compiler/introspector.
 *
 * Written here rather than taken from `kysely-bun-sqlite`, which is CJS and `require()`s Kysely — an
 * unsupported combination under Bun 1.3 once Kysely resolves as an async ESM module, and one that fails
 * or not depending on module graph order. 40 lines of first-party primitives removes the coin flip.
 */
class BunSqliteConnection implements DatabaseConnection {
  constructor(private readonly database: Database) {}

  async executeQuery<R>(compiled: CompiledQuery): Promise<QueryResult<R>> {
    const statement = this.database.query(compiled.sql)
    const parameters = compiled.parameters as unknown[]

    // Only statements that produce a result set may be `.all()`-ed; the rest report affected rows.
    // `returning` is what makes an INSERT readable, so it decides this rather than the statement kind.
    const node = compiled.query
    const returnsRows =
      node.kind === 'SelectQueryNode' || node.kind === 'RawNode' || ('returning' in node && node.returning !== undefined)

    if (returnsRows) return { rows: statement.all(...(parameters as never[])) as R[] }

    const result = statement.run(...(parameters as never[]))
    return {
      rows: [],
      numAffectedRows: BigInt(result.changes),
      insertId: BigInt(result.lastInsertRowid),
    }
  }

  async *streamQuery<R>(): AsyncIterableIterator<QueryResult<R>> {
    throw new Error('streaming is not supported by the bun:sqlite driver')
  }
}

class BunSqliteDriver implements Driver {
  private readonly connection: BunSqliteConnection

  constructor(private readonly database: Database) {
    this.connection = new BunSqliteConnection(database)
  }

  async init(): Promise<void> {}
  // One shared connection: bun:sqlite is synchronous, so there is nothing to pool.
  async acquireConnection(): Promise<DatabaseConnection> {
    return this.connection
  }
  async beginTransaction(connection: DatabaseConnection): Promise<void> {
    await connection.executeQuery(CompiledQuery.raw('begin'))
  }
  async commitTransaction(connection: DatabaseConnection): Promise<void> {
    await connection.executeQuery(CompiledQuery.raw('commit'))
  }
  async rollbackTransaction(connection: DatabaseConnection): Promise<void> {
    await connection.executeQuery(CompiledQuery.raw('rollback'))
  }
  async releaseConnection(): Promise<void> {}
  async destroy(): Promise<void> {
    this.database.close()
  }
}

function bunSqliteDialect(database: Database): Dialect {
  return {
    createDriver: () => new BunSqliteDriver(database),
    createAdapter: () => new SqliteAdapter(),
    createQueryCompiler: () => new SqliteQueryCompiler(),
    createIntrospector: (db: Kysely<unknown>) => new SqliteIntrospector(db),
  }
}

/**
 * Open the research database. WAL because ingest writes while queries read; foreign keys ON because the
 * `lines -> line_texts` reference is what makes the dedup safe.
 */
export function openDb(path: string): { db: Kysely<DB>; raw: Database } {
  const raw = new Database(path, { create: true })
  raw.run('PRAGMA journal_mode = WAL')
  raw.run('PRAGMA foreign_keys = ON')
  raw.run('PRAGMA synchronous = NORMAL')
  const db = new Kysely<DB>({ dialect: bunSqliteDialect(raw) })
  return { db, raw }
}
