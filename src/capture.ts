// One capture run: start a proxy, point one CLI invocation at it, and decide whether what came back is
// admissible evidence about the requested model.
//
// The decision is the whole point of this module. The old shell version wrote whatever prompt appeared,
// which meant a model the account cannot reach still produced a confident-looking prompt file — the CLI
// composes and sends a prompt before it learns the model is unavailable. Every rejection below is a way
// that claim can be false.

import { mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Options } from './config.ts'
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
 * Snapshot resolution is normal and must not be mistaken for substitution.
 */
function isSameModel(expected: string, actual: string): boolean {
  return actual === expected || actual.startsWith(`${expected}-`)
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

async function runCli(params: {
  binPath: string
  model: string
  options: Options
  baseUrl: string
}): Promise<{ output: string; timedOut: boolean }> {
  // Two properties matter here, and a random temp dir only has the first.
  //
  // EMPTY: run from a real project and its CLAUDE.md, git state and settings are composed into the
  // prompt, so captures would differ for reasons unrelated to the CLI version or the model.
  //
  // STABLE: the working directory is itself quoted in the prompt (the Environment section, and the
  // derived memory path), so a randomly named directory changes the prompt bytes on every single run.
  // Measured: 2.1.220 and 2.1.223 differed by 4 bytes, and the whole difference was the temp dir name.
  // A fixed path makes prompt_sha256 comparable across runs, which is the point of the tool.
  const scratchDir = params.options.cwd ?? join(tmpdir(), SCRATCH_DIR_NAME)
  if (params.options.cwd === null) {
    // Cleared, never deleted afterwards: a stable, reliably empty directory. Only ever the tool's own
    // path under the temp dir — a user-supplied --cwd is left untouched.
    await rm(scratchDir, { recursive: true, force: true })
  }
  await mkdir(scratchDir, { recursive: true })

  const environment: Record<string, string | undefined> = { ...process.env, ANTHROPIC_BASE_URL: params.baseUrl }
  // Newer CLIs refuse to start inside another Claude Code session ("cannot be launched inside another
  // Claude Code session"). This tool is often driven from one, and the inherited markers would silently
  // void every run.
  delete environment.CLAUDECODE
  delete environment.CLAUDE_CODE_ENTRYPOINT

  const child = Bun.spawn([params.binPath, '-p', params.options.prompt, '--model', params.model], {
    cwd: scratchDir,
    env: environment,
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: params.options.timeoutSeconds * 1000,
  })
  const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
  await child.exited
  // The timeout is the only thing that signals this child, so `killed` is exactly "timed out". Do not
  // also test the exit code: the CLI traps SIGTERM and exits 143 rather than dying by signal, so
  // `exitCode === null` (true for a plain binary) is false here and would misreport the cause.
  return { output: `${stdout}\n${stderr}`.trim(), timedOut: child.killed }
}

export async function captureOne(params: {
  binPath: string
  cliVersion: string
  model: string
  options: Options
}): Promise<CaptureResult> {
  const { cliVersion, model, options } = params
  const proxy = startCaptureProxy({ port: options.port })

  let cliOutput = ''
  let timedOut = false
  try {
    const run = await runCli({ binPath: params.binPath, model, options, baseUrl: proxy.baseUrl })
    cliOutput = run.output
    timedOut = run.timedOut
  } finally {
    await proxy.stop()
  }

  const candidate = proxy.best()
  const captureDate = new Date().toISOString()

  if (candidate === null) {
    const tail = cliOutput.slice(-DIAGNOSTIC_TAIL_LENGTH).trim()
    const cause = timedOut
      ? `the CLI did not finish within ${options.timeoutSeconds}s`
      : proxy.sawMessagesRequest()
        ? 'the CLI reached the API but never sent a system prompt'
        : 'the CLI never called the proxy (this version may not honour ANTHROPIC_BASE_URL)'
    const record: RunRecord = {
      status: 'excluded',
      captureDate,
      cliVersion,
      requestedModel: model,
      modelId: null,
      servedModel: null,
      ccVersion: null,
      ccEntrypoint: null,
      promptBytes: 0,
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
    promptBytes: candidate.promptBytes,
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
  }

  const aliasNote = model.startsWith('claude-') || candidate.bodyModel === model ? '' : ` (alias → ${candidate.bodyModel})`
  const summary =
    verdict === null
      ? `captured ${candidate.promptBytes}B${aliasNote} → ${relativePath}`
      : `excluded (${verdict.reason}) — ${verdict.detail}`
  return { record, summary }
}
