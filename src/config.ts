// Command-line surface. `parseArgs` does the tokenising; zod owns every rule about what a valid
// configuration is, so an invalid invocation fails before a single CLI is installed or a request sent.

import { settings } from './settings.ts'
import { parseArgs } from 'node:util'
import { z } from 'zod'

export const PACKAGE_NAME = '@anthropic-ai/claude-code'

/**
 * Captured by default. These are concrete ids rather than aliases: an alias silently follows whatever
 * Anthropic points it at, which would make a diff across dates meaningless.
 */
export const DEFAULT_MODELS = [
  'claude-opus-4-5',
  'claude-opus-4-6',
  'claude-opus-4-7',
  'claude-opus-4-8',
  'claude-opus-5',
  'claude-sonnet-4-5',
  'claude-sonnet-4-6',
  'claude-sonnet-5',
  'claude-haiku-4-5',
  'claude-fable-5',
] as const

/**
 * Semver with an optional prerelease/build tail, e.g. `2.1.220` or `2.1.220.ef5`. The charset is closed
 * (no `/`): the version becomes a directory name under `.versions/` that is later `rm -rf`ed, and an
 * open tail would let `1.0.0/../..` resolve outside the install root.
 */
const VersionString = z.string().regex(/^\d+\.\d+\.\d+[0-9A-Za-z.+-]*$/, 'expected a semver version like 2.1.223')

const Options = z
  .strictObject({
    models: z.array(z.string().min(1)).min(1, 'at least one model is required'),
    versions: z.array(VersionString),
    /** Explicitly capture the `claude` on PATH. Already the default; kept for scripts that state it. */
    installed: z.boolean(),
    /** Capture the newest version published to npm instead of the one on PATH. */
    latest: z.boolean(),
    /** Sweep every Nth published version instead of naming versions explicitly. */
    stride: z.number().int().positive().nullable(),
    /** Floor for the sweep. Below 1.0.0 the CLI predates OAuth and cannot authenticate at all. */
    minVersion: VersionString,
    outDir: z.string().min(1),
    /** 0 asks the OS for a free port, which keeps concurrent runs from colliding. */
    port: z.number().int().min(0).max(65535),
    prompt: z.string().min(1),
    timeoutSeconds: z.number().int().positive(),
    /** Working directory for the CLI run. Null means a fresh empty temp dir per run. */
    cwd: z.string().min(1).nullable(),
    keepInstalls: z.boolean(),
    /** Write excluded prompts (as evidence) under `_excluded/` instead of discarding them. */
    keepExcluded: z.boolean(),
    /** Write each capture's tool definitions JSON alongside the markdown. */
    keepTools: z.boolean(),
    /** Write every prompt-bearing request (main, subagent spawns, probes) + messages as a sidecar. */
    keepCandidates: z.boolean(),
    /** Timestamped stderr logging of every capture phase — for diagnosing where a run's time goes. */
    debug: z.boolean(),
    /**
     * Drive the interactive TUI (cc_entrypoint=cli) via tmux instead of `-p` (sdk-cli). The two
     * entrypoints compose DIFFERENT prompts, so interactive captures default to their own output
     * directory — the trees must never be mixed or diffed against each other.
     */
    interactive: z.boolean(),
    force: z.boolean(),
  })
  .refine(
    options =>
      [options.installed, options.latest, options.versions.length > 0, options.stride !== null].filter(Boolean)
        .length <= 1,
    {
      error: 'pick at most one version selector: --installed, --latest, --cli-version, or --stride',
      path: ['versions'],
    },
  )

export type Options = z.infer<typeof Options>

/** How the set of CLI versions to capture is decided. */
export type VersionSelection =
  | { kind: 'installed' }
  | { kind: 'explicit'; versions: string[] }
  | { kind: 'sweep'; stride: number; minVersion: string }
  | { kind: 'latest' }

export function versionSelection(options: Options): VersionSelection {
  if (options.versions.length > 0) return { kind: 'explicit', versions: options.versions }
  if (options.stride !== null) return { kind: 'sweep', stride: options.stride, minVersion: options.minVersion }
  if (options.latest) return { kind: 'latest' }
  // Default: the CLI the user actually runs. Defaulting to the newest published version instead would
  // install a CLI they have never used and answer a question they did not ask.
  return { kind: 'installed' }
}

export const USAGE = `capture-system-prompt — record the system prompt Claude Code sends, per CLI version and model.

Usage
  bun run capture [options]

Version selection (pick at most one; default is the \`claude\` on PATH)
      --installed         Capture the \`claude\` already on PATH. This is the default.
  -v, --cli-version <v>   Install and capture this published version. Repeatable, or comma-separated.
      --latest            Install and capture the newest version published to npm.
      --stride <n>        Sweep every nth published version (newest always included).
      --min-version <v>   Floor for --stride. Default 1.0.0 (older CLIs predate OAuth).

Models
  -m, --model <id>        Model to capture. Repeatable, or comma-separated.
                          Default: ${DEFAULT_MODELS.join(', ')}

Output
  -o, --out <dir>         Output directory. Default ./capture/sdk (see src/settings.ts)
      --keep-excluded     Also write excluded prompts under _excluded/ as evidence.
      --keep-tools        Also write each capture's tool definitions JSON alongside the .md.
      --keep-candidates   Also write EVERY prompt-bearing request the proxy saw (main prompt,
                          subagent spawns, sidecar probes) with each request's messages array —
                          the system-turn injection surface. Pair with --prompt to elicit spawns.
      --force             Re-capture runs the manifest already records as captured.
      --debug             Timestamped phase logging (install, proxy, TUI state machine, upstream).

Entrypoint
      --interactive       Capture the interactive TUI (cc_entrypoint=cli) via tmux instead of -p
                          (sdk-cli). Different prompt family; output defaults to ./capture/cli so
                          the two corpora never mix. Requires tmux on PATH.

Run behaviour
      --prompt <text>     Message sent to elicit the prompt. Default "reply with the single word: ok"
      --timeout <sec>     Per-run timeout. Default 120
      --port <n>          Proxy port. Default 0 (ephemeral).
      --cwd <dir>         Working directory for the CLI. Default: a fresh empty temp dir per run,
                          so project files never leak into the captured prompt.
      --keep-installs     Keep isolated CLI installs under .versions/ for faster re-runs.
  -h, --help              Show this message.
`

export function parseOptions(argv: string[]): Options {
  const { values } = parseArgs({
    args: argv,
    options: {
      model: { type: 'string', short: 'm', multiple: true },
      'cli-version': { type: 'string', short: 'v', multiple: true },
      installed: { type: 'boolean' },
      latest: { type: 'boolean' },
      stride: { type: 'string' },
      'min-version': { type: 'string' },
      out: { type: 'string', short: 'o' },
      port: { type: 'string' },
      prompt: { type: 'string' },
      timeout: { type: 'string' },
      cwd: { type: 'string' },
      'keep-installs': { type: 'boolean' },
      'keep-excluded': { type: 'boolean' },
      'keep-tools': { type: 'boolean' },
      'keep-candidates': { type: 'boolean' },
      interactive: { type: 'boolean' },
      debug: { type: 'boolean' },
      force: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
    allowPositionals: false,
  })

  if (values.help) {
    process.stdout.write(USAGE)
    process.exit(0)
  }

  // `minVersion` always has a value (the 1.0.0 default), so the schema cannot tell "given but unused"
  // apart from "defaulted"; only the raw flags can. Silently ignoring the flag would let a typo'd sweep
  // capture something other than what was asked.
  if (values['min-version'] !== undefined && values.stride === undefined) {
    throw new Error('--min-version only applies to a --stride sweep')
  }

  // `-m a,b -m c` and `-m a -m b` are both natural to type; accept either.
  const split = (raw: string[] | undefined) =>
    (raw ?? []).flatMap(entry => entry.split(',')).map(entry => entry.trim()).filter(entry => entry.length > 0)

  const numeric = (raw: string | undefined, flag: string) => {
    if (raw === undefined) return null
    const parsed = Number(raw)
    if (!Number.isFinite(parsed)) throw new Error(`${flag} expects a number, got ${JSON.stringify(raw)}`)
    return parsed
  }

  const models = split(values.model)
  const parsed = Options.safeParse({
    models: models.length > 0 ? models : [...DEFAULT_MODELS],
    versions: split(values['cli-version']),
    installed: values.installed ?? false,
    latest: values.latest ?? false,
    stride: numeric(values.stride, '--stride'),
    minVersion: values['min-version'] ?? '1.0.0',
    // Interactive prompts are a different document family; parking them in the sdk tree would poison
    // both corpora, so the DEFAULT out dir differs by mode. An explicit -o always wins.
    outDir: values.out ?? (values.interactive === true ? settings.cliTree : settings.sdkTree),
    port: numeric(values.port, '--port') ?? 0,
    prompt: values.prompt ?? 'reply with the single word: ok',
    timeoutSeconds: numeric(values.timeout, '--timeout') ?? 120,
    cwd: values.cwd ?? null,
    keepInstalls: values['keep-installs'] ?? false,
    keepExcluded: values['keep-excluded'] ?? false,
    keepTools: values['keep-tools'] ?? false,
    keepCandidates: values['keep-candidates'] ?? false,
    interactive: values.interactive ?? false,
    debug: values.debug ?? false,
    force: values.force ?? false,
  })

  if (!parsed.success) throw new Error(`invalid options\n${z.prettifyError(parsed.error)}`)
  return parsed.data
}
