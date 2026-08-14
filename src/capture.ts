// One capture run: start a proxy, point one CLI invocation at it, and decide whether what came back is
// admissible evidence about the requested model.
//
// The decision is the whole point of this module. The old shell version wrote whatever prompt appeared,
// which meant a model the account cannot reach still produced a confident-looking prompt file — the CLI
// composes and sends a prompt before it learns the model is unavailable. Every rejection below is a way
// that claim can be false.

import type { Subprocess } from 'bun'
import { mkdir, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Options } from './config.ts'
import { logLine } from './log.ts'
import { renderCapture, sha256 } from './markdown.ts'
import { startCaptureProxy, type PromptCandidate } from './proxy.ts'
import type { ExclusionReason, RunRecord } from './record.ts'

const EXCLUDED_SUBDIR = '_excluded'

/** Fixed, deliberately boring path: it is quoted verbatim inside every captured prompt. */
const SCRATCH_DIR_NAME = 'system-prompt-capture-workspace'
const HTTP_NOT_FOUND = 404
const HTTP_BAD_REQUEST = 400

/** Tail of the CLI's own output kept for diagnostics; enough for its one-line model error. */
const DIAGNOSTIC_TAIL_LENGTH = 400

export type CaptureResult = {
  record: RunRecord
  /** Console line describing the outcome. */
  summary: string
}

/**
 * True when `actual` is `expected` or a dated snapshot of it (`claude-opus-5` → `claude-opus-5-20260101`).
 * Only a date tail counts: `claude-sonnet-4` → `claude-sonnet-4-5` is a sibling model, not a snapshot,
 * and a bare prefix rule would wave those through both the remap and the substitution checks.
 */
function isSameModel(expected: string, actual: string): boolean {
  if (actual === expected) return true
  return actual.startsWith(`${expected}-`) && /^\d{8}$/.test(actual.slice(expected.length + 1))
}

export type Verdict = { reason: ExclusionReason; detail: string } | null

/** The admissibility decision, ordered most specific cause first. */
export function judge(candidate: PromptCandidate, requestedModel: string): Verdict {
  // Aliases (`opus`, `sonnet`) are meant to resolve to something else, so a differing body model is only
  // suspicious when a concrete id was requested.
  const requestedConcreteId = requestedModel.startsWith('claude-')
  if (requestedConcreteId && !isSameModel(requestedModel, candidate.bodyModel)) {
    return {
      reason: 'model-remapped',
      detail: `the CLI sent model ${candidate.bodyModel} for --model ${requestedModel}`,
    }
  }

  const upstream = candidate.upstream
  if (upstream === null) return { reason: 'upstream-error', detail: 'no response was observed for the request' }
  if (upstream.transportError !== null) return { reason: 'transport-error', detail: upstream.transportError }

  if (upstream.status >= HTTP_BAD_REQUEST) {
    const apiDetail = upstream.errorMessage ?? upstream.errorType ?? `HTTP ${upstream.status}`
    const unavailable = upstream.status === HTTP_NOT_FOUND || upstream.errorType === 'not_found_error'
    return {
      reason: unavailable ? 'model-unavailable' : 'upstream-error',
      detail: `API answered ${upstream.status}: ${apiDetail}`,
    }
  }

  // A 2xx without an echoed model (truncated or unusual response shape) leaves substitution unprovable
  // either way; the successful status for this model id is accepted as sufficient.
  if (upstream.servedModel !== null && !isSameModel(candidate.bodyModel, upstream.servedModel)) {
    return {
      reason: 'model-substituted',
      detail: `requested ${candidate.bodyModel} but the API served ${upstream.servedModel}`,
    }
  }
  return null
}

/**
 * The interactive driver's screen-expectation table. Every screen the TUI can show is either KNOWN
 * (matched by a rule here) or a fast bail that logs the screen — never a silent 120s timeout. The
 * maintenance loop across 389 versions of TUI variation: a run bails with 'unrecognized screen', the
 * exclusion detail contains the screen verbatim, and handling it is one new row here.
 *
 * Order matters: first match wins, and login text can share a screen with trust/onboarding wording.
 */
export type ScreenRule = {
  name: string
  pattern: RegExp
  /** `answer` presses Enter (input box is special-cased by the driver); `bail` ends the run. */
  response: 'answer' | 'bail'
}
export const SCREEN_RULES: ScreenRule[] = [
  { name: 'login screen', pattern: /select login method|claude account with subscription/i, response: 'bail' },
  { name: 'trust dialog', pattern: /do you trust the files|trust this folder|yes, proceed/i, response: 'answer' },
  {
    name: 'onboarding/theme dialog',
    pattern: /choose the text style|looks best with your|press enter to continue|enter to confirm/i,
    response: 'answer',
  },
  {
    // Model-effort onboarding (first seen: Opus 4.6 launch window, 2.1.44+): "Effort lets you
    // control thinking intensity". Enter keeps the marked "(current)" default — effort is a
    // request parameter, not prompt content, so accepting the default is composition-neutral.
    name: 'effort dialog',
    pattern: /effort in opus|use (high|medium) effort|change effort in \/model/i,
    response: 'answer',
  },
  { name: 'input box', pattern: /\? for shortcuts|^\s*│?\s*>\s/m, response: 'answer' },
]

export function classifyScreen(pane: string): ScreenRule | null {
  // Match against the ACTIVE region — the last non-empty lines — not the whole pane: some builds
  // (observed: 1.0.45) keep an already-answered dialog's text in the scrollback above the live
  // input box, and whole-pane matching classified the residue forever (a dialog loop on a screen
  // that had long since advanced). The TUI renders whatever it is currently asking at the bottom.
  const active = pane
    .split('\n')
    .filter(line => line.trim().length > 0)
    .slice(-20)
    .join('\n')
  for (const rule of SCREEN_RULES) if (rule.pattern.test(active)) return rule
  return null
}

/**
 * Strip blank lines and pure box-drawing rows so the 400-char diagnostic tail carries the screen's
 * CONTENT — a raw pane's tail is usually border characters, which diagnose nothing.
 */
export function condensePane(pane: string): string {
  return pane
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.length > 0 && /[^─│╭╮╰╯━┃┏┓┗┛═║╔╗╚╝*.…]/.test(line))
    .join('\n')
}

const SCRATCH_HOME_NAME = 'system-prompt-capture-home'

/**
 * The CLI child's environment, built from scratch rather than inherited: stray ANTHROPIC_* / CLAUDE_*
 * variables change the composed prompt invisibly, and the nested-session markers (CLAUDECODE,
 * CLAUDE_CODE_ENTRYPOINT) make newer CLIs refuse to start when this tool is driven from inside one.
 * Only what the CLI needs to run and authenticate passes through.
 */
const ENV_PASSTHROUGH = ['PATH', 'TERM', 'LANG', 'LC_ALL', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'] as const

/** Substrings that cannot appear in a properly isolated capture; a hit means host state leaked in. */
export function contaminationMarkers(promptText: string, realHome: string): string[] {
  const markers: string[] = []
  if (promptText.includes(realHome)) markers.push(`the real home path (${realHome})`)
  if (promptText.includes('gitStatus:')) markers.push('a gitStatus block')
  return markers
}

/**
 * A scratch HOME the CLI treats as the user's, wiped and re-seeded per run.
 *
 * WHY: user-level state is composed into the prompt. Measured on the pre-rewrite sweep: the global
 * ~/.claude/CLAUDE.md appeared verbatim inside captures, and live `git status` output (of the tool's own
 * repo, changing as the sweep wrote its output) accounted for spurious prompt changes. An empty cwd does
 * not close this: the memory path still embeds the real home directory (machine-scoped, username-leaking),
 * and nothing stops a CLI version from composing user settings in again. A scratch HOME removes every
 * user-level input except the credentials, seeded in so the CLI can still authenticate.
 */
async function prepareScratchHome(): Promise<{
  home: string
  realCredentialsPath: string
  seededCredentials: string | null
}> {
  const home = join(tmpdir(), SCRATCH_HOME_NAME)
  // Forensic: the scratch HOME is shared across runs (its path is baked into prompt bytes, so it
  // cannot be randomized). A previous run's CLI that outlived its kill can flush state here AFTER the
  // wipe-and-reseed below — clobbering the fresh seed and breaking the next launch's identity
  // (observed as alternating login-screen/onboarding runs). Record what we found before wiping so a
  // posthumous write is provable from the log.
  const preWipeConfig = Bun.file(join(home, '.claude.json'))
  if (await preWipeConfig.exists()) {
    logLine(`scratch: pre-wipe .claude.json mtime=${new Date(preWipeConfig.lastModified).toISOString()} size=${preWipeConfig.size}`)
  }
  await rm(home, { recursive: true, force: true })
  await mkdir(join(home, '.claude'), { recursive: true })
  // Enough onboarding state that a pristine config does not drop `-p` into first-run setup. The
  // interactive TUI checks more than the credentials file: without the account identity from the real
  // ~/.claude.json some versions intermittently show the login screen despite valid credentials
  // (observed as random per-model "did not finish" exclusions). Only identity keys are copied — no
  // settings, so prompt composition stays isolated.
  const config: Record<string, unknown> = { hasCompletedOnboarding: true }
  try {
    const realConfig = await Bun.file(join(homedir(), '.claude.json')).json()
    for (const key of ['oauthAccount', 'userID'] as const) {
      if (realConfig?.[key] !== undefined) config[key] = realConfig[key]
    }
  } catch {
    // No real config (API-key auth): the bare onboarding flag is all there is to seed.
  }
  const configText = `${JSON.stringify(config)}\n`
  await Bun.write(join(home, '.claude.json'), configText)
  // The account fingerprint makes multi-account sweeps attributable from the log alone: prompt
  // composition is subscription-tier-dependent (feature flags evaluate with the tier), so "which
  // account swept this cell" must be answerable. sha8 of the identity keys — no PII in the log.
  const accountTag = config.oauthAccount !== undefined ? sha256(JSON.stringify(config.oauthAccount)).slice(0, 8) : 'none'
  logLine(`scratch: seeded .claude.json sha=${sha256(configText).slice(0, 8)} keys=[${Object.keys(config).join(',')}] account=${accountTag}`)

  const realCredentialsPath = join(homedir(), '.claude', '.credentials.json')
  const realCredentials = Bun.file(realCredentialsPath)
  let seededCredentials: string | null = null
  if (await realCredentials.exists()) {
    seededCredentials = await realCredentials.text()
    await Bun.write(join(home, '.claude', '.credentials.json'), seededCredentials)
  }
  return { home, realCredentialsPath, seededCredentials }
}

type RunEnvironment = {
  scratchDir: string
  home: string
  environment: Record<string, string>
  realCredentialsPath: string
  seededCredentials: string | null
}

/** Shared by both runners: stable empty cwd, scratch HOME, and the from-scratch environment. */
async function prepareRunEnvironment(options: Options, baseUrl: string): Promise<RunEnvironment> {
  // Two properties matter here, and a random temp dir only has the first.
  //
  // EMPTY: run from a real project and its CLAUDE.md, git state and settings are composed into the
  // prompt, so captures would differ for reasons unrelated to the CLI version or the model.
  //
  // STABLE: the working directory is itself quoted in the prompt (the Environment section, and the
  // derived memory path), so a randomly named directory changes the prompt bytes on every single run.
  // Measured: 2.1.220 and 2.1.223 differed by 4 bytes, and the whole difference was the temp dir name.
  // A fixed path makes prompt_sha256 comparable across runs, which is the point of the tool.
  const scratchDir = options.cwd ?? join(tmpdir(), SCRATCH_DIR_NAME)
  if (options.cwd === null) {
    // Cleared, never deleted afterwards: a stable, reliably empty directory. Only ever the tool's own
    // path under the temp dir — a user-supplied --cwd is left untouched.
    await rm(scratchDir, { recursive: true, force: true })
  }
  await mkdir(scratchDir, { recursive: true })

  const { home, realCredentialsPath, seededCredentials } = await prepareScratchHome()
  const environment: Record<string, string> = {
    HOME: home,
    ANTHROPIC_BASE_URL: baseUrl,
    // Freeze runtime feature flags: GrowthBook values are fetched over nonessential traffic and are
    // cached-may-be-stale, so a mid-run fetch could mutate prompt composition. The scratch HOME already
    // starts each run with an empty flag cache; this stops the refill, making "baseline" exact.
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    // The auto-updater/installer migration runs on first launch from a pristine HOME — which is EVERY
    // launch here — and can mutate the very install being measured. Observed: a sweep's pinned
    // `.versions/<v>/node_modules/.bin/claude` disappeared between two runs of the same version.
    DISABLE_AUTOUPDATER: '1',
    // A child git spawned by the CLI (observed: 2.0.63's marketplace fetch) can write a credential
    // prompt onto the shared TTY and EAT STDIN — the TUI's trust dialog then ignores every keystroke
    // the driver sends (diagnosed from a dialog-loop bail whose screen quoted "Username for
    // 'https://github.com':" under the dialog). Make git fail fast instead of prompting.
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: 'true',
  }
  for (const key of ENV_PASSTHROUGH) {
    const value = process.env[key]
    if (value !== undefined) environment[key] = value
  }
  return { scratchDir, home, environment, realCredentialsPath, seededCredentials }
}

/**
 * An OAuth refresh during the run lands in the scratch copy; write it back so the user's real session
 * is not left holding a stale (possibly rotated-out) token.
 */
async function writeBackCredentials(run: RunEnvironment): Promise<void> {
  const scratchCredentials = Bun.file(join(run.home, '.claude', '.credentials.json'))
  if (run.seededCredentials !== null && (await scratchCredentials.exists())) {
    const refreshed = await scratchCredentials.text()
    if (refreshed !== run.seededCredentials) {
      // Token rotation is a leading suspect whenever "first run works, the rest hit login screens" —
      // make every rotation visible in the run log, and make a write-back failure loud.
      try {
        await Bun.write(run.realCredentialsPath, refreshed)
        logLine(`credentials: CLI refreshed the OAuth token during this run — written back to ${run.realCredentialsPath}`)
      } catch (error) {
        logLine(
          `credentials: CLI refreshed the OAuth token but write-back FAILED (${error instanceof Error ? error.message : String(error)}) — subsequent runs will seed the STALE token`,
        )
        throw error
      }
    }
  }
}

async function runCli(params: {
  binPath: string
  model: string
  options: Options
  baseUrl: string
}): Promise<{ output: string; timedOut: boolean; cause?: string }> {
  const run = await prepareRunEnvironment(params.options, params.baseUrl)

  let child: Subprocess<'ignore', 'pipe', 'pipe'>
  try {
    child = Bun.spawn([params.binPath, '-p', params.options.prompt, '--model', params.model], {
      cwd: run.scratchDir,
      env: run.environment,
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: params.options.timeoutSeconds * 1000,
    })
  } catch (error) {
    // A binary that vanished (auto-update, interrupted install) is this run's failure, not the sweep's:
    // surface it as a normal no-prompt exclusion so the remaining (version × model) pairs still run.
    return { output: `could not launch ${params.binPath}: ${error instanceof Error ? error.message : String(error)}`, timedOut: false }
  }
  const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
  await child.exited

  await writeBackCredentials(run)

  // The timeout is the only thing that signals this child, so `killed` is exactly "timed out". Do not
  // also test the exit code: the CLI traps SIGTERM and exits 143 rather than dying by signal, so
  // `exitCode === null` (true for a plain binary) is false here and would misreport the cause.
  return { output: `${stdout}\n${stderr}`.trim(), timedOut: child.killed }
}

/**
 * Drive the interactive TUI (`cc_entrypoint=cli`) in a detached tmux session.
 *
 * `-p` composes a DIFFERENT prompt from an interactive session — different identity line, different
 * section set — so an interactive corpus is its own tree, never comparable with sdk-cli captures.
 * The TUI needs a real terminal and shows dialogs before its input box; this reads the screen and
 * answers each distinct dialog once:
 *   - folder-trust prompt   -> Enter (accepts the preselected "Yes, proceed")
 *   - theme/onboarding      -> Enter
 *   - input box visible     -> type the elicitation message, Enter
 * Completion is decided by the PROXY, not the screen: `captured()` turns true once a system prompt
 * with a settled upstream has been recorded, plus a grace pause so the largest candidate wins.
 */
async function runCliInteractive(params: {
  binPath: string
  model: string
  options: Options
  baseUrl: string
  captured: () => boolean
  /** True once ANY /v1/messages request reached the proxy — the send-verify signal. */
  progressed: () => boolean
  /** True once a request carrying a real system prompt was recorded (upstream may still be pending). */
  hasCandidate: () => boolean
  /** Requests seen so far — makes the stall heartbeat quantitative. */
  requestCount: () => number
  debug: (message: string) => void
}): Promise<{ output: string; timedOut: boolean; cause?: string }> {
  const probe = Bun.spawnSync(['tmux', '-V'], { stdout: 'pipe', stderr: 'pipe' })
  if (probe.exitCode !== 0) {
    return { output: 'interactive capture needs tmux on PATH (used as the terminal driver)', timedOut: false }
  }

  const run = await prepareRunEnvironment(params.options, params.baseUrl)
  params.debug('interactive: environment prepared (scratch cwd + HOME)')
  const session = `spp-${Date.now().toString(36)}`
  // A launcher script sidesteps every quoting hazard of passing env + argv through tmux's shell-command.
  const launcher = join(run.scratchDir, '.spp-launch.sh')
  const exports = Object.entries(run.environment)
    .map(([key, value]) => `export ${key}=${JSON.stringify(value)}`)
    .join('\n')
  await Bun.write(launcher, `#!/bin/sh\ncd ${JSON.stringify(run.scratchDir)}\n${exports}\nexec ${JSON.stringify(params.binPath)} --model ${JSON.stringify(params.model)}\n`)

  const started = Bun.spawnSync(
    ['tmux', 'new-session', '-d', '-s', session, '-x', '220', '-y', '50', `sh ${launcher}`],
    { stdout: 'pipe', stderr: 'pipe' },
  )
  if (started.exitCode !== 0) {
    return { output: `tmux new-session failed: ${started.stderr.toString().trim()}`, timedOut: false }
  }
  params.debug(`interactive: tmux session ${session} started`)
  // The pane's root PID: kill-session only SIGNALS this tree; death is asynchronous. The finally
  // below must wait for it, or the dying CLI's shutdown state-flush lands AFTER the next run has
  // wiped and re-seeded the shared scratch HOME — clobbering its identity seed (observed as
  // alternating login-screen/onboarding failures tracking the predecessor's death mode).
  const panePid = Number(
    Bun.spawnSync(['tmux', 'list-panes', '-t', session, '-F', '#{pane_pid}'], { stdout: 'pipe', stderr: 'pipe' })
      .stdout.toString()
      .trim(),
  )

  const deadline = Date.now() + params.options.timeoutSeconds * 1000
  let sentMessage = false
  let sentMessageAt = 0
  let firstSentAt = 0
  let submitAttempts = 0
  let sameScreenAnswers = 0
  let lastPane = ''
  let lastAnswered = ''
  let lastActionAt = 0
  const sendEnter = () => {
    Bun.spawnSync(['tmux', 'send-keys', '-t', session, 'Enter'])
    lastActionAt = Date.now()
  }
  // Debug: log only STATE CHANGES (screen changed, action taken) plus a 5s heartbeat — logging every
  // 400ms poll of an unchanged screen would bury the signal the flag exists to expose.
  let lastLoggedPane = ''
  let unknownStableSince: number | null = null
  let lastHeartbeat = Date.now()
  try {
    while (Date.now() < deadline) {
      if (params.captured()) {
        params.debug('interactive: proxy confirmed capture — grace pause for larger candidates')
        // Grace so the harness prompt can displace any smaller probe that arrived first.
        await Bun.sleep(1500)
        return { output: lastPane, timedOut: false }
      }
      const paneResult = Bun.spawnSync(['tmux', 'capture-pane', '-p', '-t', session], { stdout: 'pipe', stderr: 'pipe' })
      if (paneResult.exitCode !== 0) {
        params.debug('interactive: tmux session gone (CLI exited on its own)')
        // Session gone: the CLI exited on its own (auth failure, crash). Not a timeout.
        return { output: lastPane, timedOut: false }
      }
      const pane = paneResult.stdout.toString()
      const paneChanged = pane !== lastPane && pane.trim().length > 0
      lastPane = pane
      const rule = classifyScreen(pane)
      if (paneChanged) {
        unknownStableSince = null
        if (pane !== lastLoggedPane) {
          const headline = pane.split('\n').find(line => line.trim().length > 0)?.trim().slice(0, 90) ?? ''
          params.debug(`interactive: screen changed [${rule?.name ?? 'UNRECOGNIZED'}] — "${headline}"`)
          lastLoggedPane = pane
        }
      } else if (Date.now() - lastHeartbeat > 5000) {
        params.debug(
          `interactive: waiting (screen: ${rule?.name ?? 'UNRECOGNIZED'}, message ${sentMessage ? 'sent' : 'NOT sent'}, ${params.requestCount()} requests seen, ${params.hasCandidate() ? 'prompt candidate recorded' : 'NO system prompt yet'})`,
        )
        lastHeartbeat = Date.now()
      }

      // Prompt-less stall bail, on the FIRST-submit clock (resend resets sentMessageAt, so it cannot
      // time this). The system prompt travels in the REQUEST: once a real submit takes, the candidate
      // appears within ~200ms. 30s past the first submit with Enter re-pressed every 10s and still no
      // candidate means this launch will not produce one.
      if (sentMessage && params.progressed() && !params.hasCandidate() && firstSentAt > 0 && Date.now() - firstSentAt > 30_000) {
        params.debug(`interactive: bailing — ${params.requestCount()} requests in 30s since first submit, none carrying a system prompt, ${submitAttempts} submit attempt(s)`)
        return {
          output: `stalled after submit:\n${condensePane(lastPane)}`,
          timedOut: false,
          cause: `prompt-less stall: ${params.requestCount()} request(s) and ${submitAttempts} submit attempt(s) within 30s of first submit, none carrying a system prompt`,
        }
      }

      // Screen-expectation enforcement: a STABLE screen no rule recognizes, before the message went
      // out, will never advance on its own — bail fast and put the screen itself in the exclusion
      // detail, so handling the scenario is one new SCREEN_RULES row instead of a 120s mystery.
      if (rule === null && !sentMessage && pane.trim().length > 0) {
        unknownStableSince ??= Date.now()
        if (Date.now() - unknownStableSince > 15_000) {
          params.debug('interactive: bailing — unrecognized screen held for 15s')
          return {
            output: `unrecognized screen (no SCREEN_RULES match, stable 15s):\n${condensePane(pane)}`,
            timedOut: false,
            cause: 'unrecognized screen held for 15s — add a SCREEN_RULES row for the screen quoted in this detail',
          }
        }
      } else {
        unknownStableSince = null
      }

      if (rule?.response === 'bail') {
        params.debug(`interactive: ${rule.name} — bailing (a retry usually wins the credential race)`)
        return {
          output: `${rule.name}:\n${condensePane(pane)}`,
          timedOut: false,
          cause: `${rule.name} shown — seeded credentials lost the startup race (a retry usually heals this)`,
        }
      }

      // Answer known dialogs. A DISTINCT screen is answered immediately; the SAME screen is
      // re-answered after a cooldown — a keystroke can race the dialog's render and vanish.
      const canAct = pane !== lastAnswered || Date.now() - lastActionAt > 3000
      if (canAct && rule !== null && rule.response === 'answer') {
        if (rule.name === 'input box') {
          if (!sentMessage) {
            Bun.spawnSync(['tmux', 'send-keys', '-t', session, '-l', params.options.prompt])
            // Settle before Enter: a keystroke burst flowing straight into Enter trips old TUIs'
            // paste heuristics, which turn the Enter into a literal newline instead of a submit
            // (measured: 2.0.x stalls whose bail screen still showed the message in the input box).
            await Bun.sleep(300)
            sendEnter()
            params.debug('interactive: input box detected — elicitation message typed and submitted')
            sentMessage = true
            sentMessageAt = Date.now()
            if (firstSentAt === 0) firstSentAt = Date.now()
            submitAttempts += 1
            lastAnswered = pane
          }
        } else {
          // A dialog whose screen never advances despite answers is a loop, not a race (observed:
          // 1.0.3's trust dialog ignoring Enter 15 times). Escalate to option-select ('1' + Enter —
          // old TUIs pick options by number), then bail with the screen so the fix is one rule edit.
          sameScreenAnswers = pane === lastAnswered ? sameScreenAnswers + 1 : 1
          if (sameScreenAnswers >= 8) {
            params.debug(`interactive: bailing — ${rule.name} answered ${sameScreenAnswers} times without the screen advancing`)
            return {
              output: `dialog loop on ${rule.name}:\n${condensePane(pane)}`,
              timedOut: false,
              cause: `dialog loop: ${rule.name} answered ${sameScreenAnswers} times without the screen advancing — this build wants a different keystroke (screen quoted in this detail)`,
            }
          }
          if (sameScreenAnswers >= 3) {
            Bun.spawnSync(['tmux', 'send-keys', '-t', session, '-l', '1'])
            await Bun.sleep(150)
            sendEnter()
            params.debug(`interactive: ${rule.name} unmoved after ${sameScreenAnswers - 1} answers — escalated to option-select ('1' + Enter)`)
          } else {
            sendEnter()
            params.debug(`interactive: answered ${rule.name} (Enter)`)
          }
          lastAnswered = pane
        }
      }

      // Send-verify-resend: typed text can sit unsubmitted when the Enter raced a repaint or was
      // eaten by paste heuristics. The signal for "the submit took" is a CANDIDATE (the system prompt
      // travels in the request, arriving within ~200ms of a real submit) — NOT proxy traffic:
      // 2.0.x-era CLIs fire a promptless warmup request at boot, which defused the old traffic-based
      // gate and let a swallowed Enter sit for the whole timeout. Re-pressing Enter on an already
      // submitted (empty) input box is a no-op, so retrying is safe in every state.
      if (sentMessage && !params.hasCandidate() && Date.now() - sentMessageAt > 10_000) {
        if (pane.includes(params.options.prompt.slice(0, 24))) {
          params.debug('interactive: no prompt-bearing request 10s after submit and message still on screen — re-pressing Enter')
          sendEnter()
          submitAttempts += 1
        } else {
          params.debug('interactive: no prompt-bearing request 10s after submit and message gone — will retype')
          sentMessage = false
        }
        sentMessageAt = Date.now()
      }

      await Bun.sleep(400)
    }
    return { output: lastPane, timedOut: true }
  } finally {
    Bun.spawnSync(['tmux', 'kill-session', '-t', session], { stdout: 'pipe', stderr: 'pipe' })
    await waitForProcessDeath(panePid, params.debug)
    await writeBackCredentials(run)
  }
}

/**
 * Blocks until `pid` is gone (poll via signal 0), so no killed CLI outlives its run and writes into
 * the next run's freshly seeded scratch HOME. The cap is generous — a CLI that survives 8s of SIGHUP
 * gets escalated to SIGKILL, because a straggler is exactly the cross-run contamination this guards.
 */
async function waitForProcessDeath(pid: number, debug: (message: string) => void): Promise<void> {
  if (!Number.isFinite(pid) || pid <= 0) return
  const cap = Date.now() + 8000
  for (let alive = true; alive; ) {
    try {
      process.kill(pid, 0)
    } catch {
      alive = false
      break
    }
    if (Date.now() > cap) {
      debug(`teardown: pane pid ${pid} still alive 8s after kill-session — escalating to SIGKILL`)
      try {
        process.kill(pid, 9)
      } catch {}
      break
    }
    await Bun.sleep(100)
  }
  debug(`teardown: CLI process tree dead — scratch HOME safe to reuse`)
}

export async function captureOne(params: {
  binPath: string
  cliVersion: string
  model: string
  options: Options
}): Promise<CaptureResult> {
  const { cliVersion, model, options } = params
  // Per-run logger: elapsed-ms timestamps make the delay culprits legible (install vs TUI vs API).
  // The run log ALWAYS receives the full stream; --debug only controls the terminal.
  const runStart = Date.now()
  const debug: (message: string) => void = message => {
    const line = `[${String(Date.now() - runStart).padStart(6)}ms ${model}] ${message}`
    logLine(line)
    if (options.debug) process.stderr.write(`    [debug ${line.slice(1)}\n`)
  }
  const proxy = startCaptureProxy({ port: options.port, log: debug })
  debug(`proxy listening at ${proxy.baseUrl}`)

  let cliOutput = ''
  let timedOut = false
  let bailCause: string | null = null
  try {
    const shared = { binPath: params.binPath, model, options, baseUrl: proxy.baseUrl }
    const run = options.interactive
      ? await runCliInteractive({
          ...shared,
          // The proxy is the completion signal: a recorded system prompt whose upstream has settled.
          captured: () => {
            const best = proxy.best()
            return best !== null && best.upstream !== null
          },
          progressed: () => proxy.sawMessagesRequest(),
          hasCandidate: () => proxy.best() !== null,
          requestCount: () => proxy.messagesSeen(),
          debug,
        })
      : await runCli(shared)
    cliOutput = run.output
    timedOut = run.timedOut
    bailCause = run.cause ?? null
  } finally {
    await proxy.stop()
    debug('proxy stopped')
  }

  const candidate = proxy.best()
  const captureDate = new Date().toISOString()

  if (candidate === null) {
    const tail = cliOutput.slice(-DIAGNOSTIC_TAIL_LENGTH).trim()
    // Timeout messages carry whether the proxy saw traffic: a wedge BEFORE the first request (retry
    // usually heals it) reads differently from a run that reached the API and stalled after.
    // A runner-provided cause is exact (which bail fired, and why); the generic chain is the fallback.
    const cause = bailCause ?? (timedOut
      ? proxy.sawMessagesRequest()
        ? `timed out after ${options.timeoutSeconds}s having reached the API without a system prompt`
        : `timed out after ${options.timeoutSeconds}s without ever calling the proxy (wedged pre-request — a retry usually heals this)`
      : proxy.sawMessagesRequest()
        ? 'the CLI reached the API but never sent a system prompt'
        : 'the CLI never called the proxy (this version may not honour ANTHROPIC_BASE_URL)')
    const record: RunRecord = {
      status: 'excluded',
      captureDate,
      cliVersion,
      requestedModel: model,
      modelId: null,
      servedModel: null,
      ccVersion: null,
      ccEntrypoint: null,
      ccAttestation: null,
      ccWorkload: null,
      promptBytes: 0,
      systemBlockBytes: null,
      toolsSha256: null,
      toolCount: null,
      promptSha256: null,
      upstreamStatus: null,
      exclusionReason: 'no-prompt-captured',
      exclusionDetail: tail.length > 0 ? `${cause} — CLI said: ${tail}` : cause,
      outputPath: null,
    }
    return { record, summary: `excluded (no-prompt-captured) — ${cause}` }
  }

  const verdict = judge(candidate, model)
  const relativePath = verdict === null ? join(cliVersion, `${model}.md`) : join(EXCLUDED_SUBDIR, cliVersion, `${model}.md`)
  const willWrite = verdict === null || options.keepExcluded

  const record: RunRecord = {
    status: verdict === null ? 'captured' : 'excluded',
    captureDate,
    cliVersion,
    requestedModel: model,
    modelId: candidate.bodyModel,
    servedModel: candidate.upstream?.servedModel ?? null,
    ccVersion: candidate.ccVersion,
    ccEntrypoint: candidate.ccEntrypoint,
    ccAttestation: candidate.ccAttestation,
    ccWorkload: candidate.ccWorkload,
    promptBytes: candidate.promptBytes,
    systemBlockBytes: candidate.systemBlockBytes,
    toolsSha256: candidate.toolsSha256,
    toolCount: candidate.toolCount,
    promptSha256: sha256(candidate.promptText),
    upstreamStatus: candidate.upstream?.status ?? null,
    exclusionReason: verdict?.reason ?? null,
    exclusionDetail: verdict?.detail ?? null,
    outputPath: willWrite ? relativePath : null,
  }

  if (willWrite) {
    const absolutePath = join(options.outDir, relativePath)
    await mkdir(dirname(absolutePath), { recursive: true })
    await Bun.write(absolutePath, renderCapture(record, candidate.promptText))
    if (options.keepTools && candidate.toolsJson !== null) {
      // Alongside the capture, same basename: the tool definitions are the other instruction channel
      // of the same request, and tools_sha256 in the frontmatter binds the two files together.
      await Bun.write(absolutePath.replace(/\.md$/, '.tools.json'), `${candidate.toolsJson}\n`)
    }
    if (options.keepCandidates) {
      // The full request census: every prompt-bearing /v1/messages this run produced — the main
      // prompt, subagent spawns (their own system prompts, never in the main capture), and sidecar
      // probes — each with its messages array, which is where system-turn injections travel.
      const census = proxy.all().map((c, index) => ({
        index,
        bodyModel: c.bodyModel,
        promptBytes: c.promptBytes,
        promptSha256: sha256(c.promptText),
        systemBlockBytes: c.systemBlockBytes,
        toolCount: c.toolCount,
        upstreamStatus: c.upstream?.status ?? null,
        promptText: c.promptText,
        messages: c.messagesJson !== null ? JSON.parse(c.messagesJson) : null,
      }))
      await Bun.write(absolutePath.replace(/\.md$/, '.candidates.json'), `${JSON.stringify(census, null, 2)}\n`)
    }
  }

  const aliasNote = model.startsWith('claude-') || candidate.bodyModel === model ? '' : ` (alias → ${candidate.bodyModel})`
  // Tripwire, not a guarantee: the isolated HOME and empty cwd should make these markers impossible, so
  // any hit means a CLI version found a path to host state that isolation does not cover yet.
  const leakage = contaminationMarkers(candidate.promptText, homedir())
  const leakNote = leakage.length > 0 ? ` — WARNING: prompt contains ${leakage.join(' and ')}` : ''
  const summary =
    verdict === null
      ? `captured ${candidate.promptBytes}B${aliasNote} → ${relativePath}${leakNote}`
      : `excluded (${verdict.reason}) — ${verdict.detail}${leakNote}`
  return { record, summary }
}
