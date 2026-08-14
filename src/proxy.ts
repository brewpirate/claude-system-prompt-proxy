// Capture proxy — records the composed system prompt Claude Code actually sends, plus what the API
// answered. One proxy instance serves exactly one CLI run (one version × one model), so everything it
// observes belongs to that run and no cross-run bookkeeping is needed.
//
// WHY A PROXY: a model's rendering of its own prompt is unreliable. The request body is ground truth —
// byte-exact, not declinable, and captured before the forward, so it survives an upstream failure.
//
// WHY WE ALSO READ THE RESPONSE: the request alone cannot tell you whether the model was real. An
// unavailable model still gets a fully composed prompt sent for it; the API answers 404 not_found_error.
// Writing that prompt as a capture of the requested model would be a fabrication. The response is the
// only place that truth lives, so the proxy tees it and records the verdict alongside the prompt.

import { z } from 'zod'
import { sha256 } from './markdown.ts'

const UPSTREAM_ORIGIN = 'https://api.anthropic.com'
const MESSAGES_PATHNAME = '/v1/messages'

// The composed prompt is prefixed with a telemetry line the harness prepends, e.g.
//   x-anthropic-billing-header: cc_version=2.1.223.ef5; cc_entrypoint=cli;
// That is metadata, not prompt: it is stripped from the body and promoted into frontmatter instead.
const BILLING_HEADER_PREFIX = 'x-anthropic-billing-header:'

// Enough to reach the first SSE `message_start` event (which carries the served model) or a whole error
// body. We never need the completion itself, so inspection stops here and releases the stream.
const INSPECTION_BYTE_LIMIT = 128 * 1024

// Hop-by-hop and body-framing headers must not be replayed: the forwarded body is re-framed by fetch,
// and `accept-encoding: identity` upstream means the response we relay is never compressed.
const REQUEST_HEADERS_TO_DROP = ['host', 'content-length', 'connection', 'transfer-encoding'] as const
const RESPONSE_HEADERS_TO_DROP = ['content-encoding', 'content-length', 'transfer-encoding', 'connection'] as const

const HTTP_BAD_GATEWAY = 502

const SystemBlock = z.union([z.string(), z.looseObject({ text: z.string().optional() })])

const RequestBody = z.looseObject({
  model: z.string().optional(),
  system: z.union([z.string(), z.array(SystemBlock)]).optional(),
  tools: z.array(z.unknown()).optional(),
  messages: z.array(z.unknown()).optional(),
})

/**
 * Account and workspace integrations the harness merges into the request: `cp__` connector tools and
 * `mcp__` (claude.ai-managed or locally configured MCP) tools. They are environment state, not CLI
 * surface — a capture taken on an account with Outlook wired up must compare equal to one taken
 * without it — so they are excluded from the recorded toolset. `src/clean.ts` applies the same rule
 * retroactively to an already-captured corpus.
 */
export function isEnvironmentTool(name: string): boolean {
  return name.startsWith('cp__') || name.startsWith('mcp__')
}

/** The CLI-native tools of a request: everything except environment integrations. */
export function nativeToolsOf(tools: unknown[] | undefined): unknown[] | undefined {
  if (tools === undefined) return undefined
  return tools.filter(tool => {
    const name = (tool as { name?: unknown } | null)?.name
    return typeof name !== 'string' || !isEnvironmentTool(name)
  })
}

const ErrorEnvelope = z.looseObject({
  error: z.looseObject({
    type: z.string().optional(),
    message: z.string().optional(),
  }),
})

/** What the API said about the request that carried a given prompt. */
export type UpstreamOutcome = {
  status: number
  errorType: string | null
  errorMessage: string | null
  /** Model echoed back by the API (`message_start.model`) — what actually served the request. */
  servedModel: string | null
  /** Set when the request never reached the API at all (DNS, TLS, offline). */
  transportError: string | null
}

/** One `/v1/messages` request that carried a non-empty system prompt. */
export type PromptCandidate = {
  /** `model` field of the request body — what the CLI resolved the `--model` argument to. */
  bodyModel: string
  promptText: string
  promptBytes: number
  /**
   * Byte length of each system block as sent, billing header excluded. The wire `system` is an array
   * (prefix / static / dynamic per the harness's cache scoping); the flattened promptText erases that
   * partition, so it is preserved here.
   */
  systemBlockBytes: number[]
  ccVersion: string | null
  ccEntrypoint: string | null
  /** True when the billing header carried a `cch=` attestation token (NATIVE_CLIENT_ATTESTATION). */
  ccAttestation: boolean | null
  /** `cc_workload` from the billing header, when present. */
  ccWorkload: string | null
  /** SHA-256 of the request's tool definitions JSON — the second instruction channel. */
  toolsSha256: string | null
  toolCount: number | null
  /** Pretty-printed tool definitions, written alongside the capture with --keep-tools. */
  toolsJson: string | null
  /**
   * Pretty-printed `messages` array of the request — the THIRD instruction surface: system-turn
   * injections (system-reminders, rule modifications) travel here, not in `system`. Preserved for
   * --keep-candidates; null when the request had none.
   */
  messagesJson: string | null
  upstream: UpstreamOutcome | null
}

export type CaptureProxy = {
  /** Base URL to hand the CLI via ANTHROPIC_BASE_URL. */
  readonly baseUrl: string
  /**
   * The run's harness prompt: the largest system prompt seen. A run also emits a warmup with no system
   * field and small quota/title-generation probes (~1 KB, often on a different model id); the harness
   * prompt is an order of magnitude larger, so largest-wins picks it regardless of arrival order.
   */
  best(): PromptCandidate | null
  /** Every candidate, largest first — kept for diagnostics when a run is excluded. */
  all(): PromptCandidate[]
  /** True if any `/v1/messages` request arrived, even one without a system prompt. */
  sawMessagesRequest(): boolean
  /** How many `/v1/messages` requests arrived — the stall diagnostic (traffic without a prompt). */
  messagesSeen(): number
  /** Drains in-flight response inspections, then closes the listener. */
  stop(): Promise<void>
}

/** The `system` field is a string or an array of content blocks; normalise both to a list of texts. */
function systemBlocksOf(systemField: z.infer<typeof RequestBody>['system']): string[] {
  if (typeof systemField === 'string') return [systemField]
  if (Array.isArray(systemField)) {
    return systemField.map(block => (typeof block === 'string' ? block : (block.text ?? '')))
  }
  return []
}

/** Split the leading billing-header line off the prompt and pull its attribution fields out. */
function splitBillingHeader(systemText: string): {
  ccVersion: string | null
  ccEntrypoint: string | null
  ccAttestation: boolean | null
  ccWorkload: string | null
  promptText: string
} {
  const firstLineEnd = systemText.indexOf('\n')
  const firstLine = firstLineEnd === -1 ? systemText : systemText.slice(0, firstLineEnd)
  if (!firstLine.startsWith(BILLING_HEADER_PREFIX)) {
    return { ccVersion: null, ccEntrypoint: null, ccAttestation: null, ccWorkload: null, promptText: systemText }
  }
  return {
    ccVersion: firstLine.match(/cc_version=([^;\s]+)/)?.[1] ?? null,
    ccEntrypoint: firstLine.match(/cc_entrypoint=([^;\s]+)/)?.[1] ?? null,
    // The attestation token is a body-hash the CLI's HTTP stack injects; its arrival is the early
    // warning that base-URL interception may one day be server-verified. Recorded, never parsed.
    ccAttestation: /(?:^|[;\s])cch=/.test(firstLine),
    ccWorkload: firstLine.match(/cc_workload=([^;\s]+)/)?.[1] ?? null,
    promptText: firstLineEnd === -1 ? '' : systemText.slice(firstLineEnd + 1),
  }
}

/**
 * Pull the served model out of a response body. Streaming responses announce it in the first
 * `message_start` event; non-streaming ones carry it at the top level. Returns null while the body is
 * still too short to tell — that is the signal to keep reading.
 */
function servedModelFrom(bodyText: string): string | null {
  for (const line of bodyText.split('\n')) {
    if (!line.startsWith('data: ')) continue
    try {
      const event = JSON.parse(line.slice('data: '.length)) as { type?: string; message?: { model?: string } }
      if (event.type === 'message_start' && typeof event.message?.model === 'string') return event.message.model
    } catch {
      // Partial trailing event — more bytes will complete it.
    }
  }
  try {
    const document = JSON.parse(bodyText) as { type?: string; model?: string }
    if (document.type === 'message' && typeof document.model === 'string') return document.model
  } catch {
    // Not a complete JSON document (streaming, or truncated).
  }
  return null
}

function errorFrom(bodyText: string): { type: string | null; message: string | null } {
  try {
    const parsed = ErrorEnvelope.safeParse(JSON.parse(bodyText))
    if (parsed.success) return { type: parsed.data.error.type ?? null, message: parsed.data.error.message ?? null }
  } catch {
    // Non-JSON error body (gateway HTML, empty). The status code still carries the verdict.
  }
  return { type: null, message: null }
}

async function inspectResponse(stream: ReadableStream<Uint8Array>, status: number): Promise<UpstreamOutcome> {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let bodyText = ''
  let bytesRead = 0
  try {
    while (bytesRead < INSPECTION_BYTE_LIMIT) {
      const { done, value } = await reader.read()
      if (done) break
      bytesRead += value.byteLength
      bodyText += decoder.decode(value, { stream: true })
      // The served model arrives in the first event; nothing later can change the verdict.
      if (status < 400 && servedModelFrom(bodyText) !== null) break
    }
  } finally {
    void reader.cancel().catch(() => {})
  }
  const failure = status >= 400 ? errorFrom(bodyText) : { type: null, message: null }
  return {
    status,
    errorType: failure.type,
    errorMessage: failure.message,
    servedModel: servedModelFrom(bodyText),
    transportError: null,
  }
}

export function startCaptureProxy(options: { port?: number; log?: (message: string) => void } = {}): CaptureProxy {
  const candidates: PromptCandidate[] = []
  const pendingInspections = new Set<Promise<void>>()
  const log = options.log ?? (() => {})
  let sawMessages = false
  let messageCount = 0

  function recordCandidate(requestBody: ArrayBuffer): PromptCandidate | null {
    let parsed: z.infer<typeof RequestBody>
    try {
      parsed = RequestBody.parse(JSON.parse(new TextDecoder().decode(requestBody)))
    } catch {
      return null
    }
    const messages = parsed.messages
    const blocks = systemBlocksOf(parsed.system)
    const { ccVersion, ccEntrypoint, ccAttestation, ccWorkload, promptText } = splitBillingHeader(blocks.join('\n'))
    // Warmups carry no system field; they are not the harness prompt and must not shadow it.
    if (promptText.trim().length === 0) return null

    const promptBytes = Buffer.byteLength(promptText, 'utf8')
    // Newer CLIs send the billing header as its own block; older ones inline it as the first line of a
    // single string block. Either way the recorded partition covers prompt content only.
    const contentBlocks = blocks.filter(block => !block.startsWith(BILLING_HEADER_PREFIX))
    const systemBlockBytes =
      blocks.length === 1 ? [promptBytes] : contentBlocks.map(block => Buffer.byteLength(block, 'utf8'))

    const nativeTools = nativeToolsOf(parsed.tools)

    const candidate: PromptCandidate = {
      bodyModel: parsed.model ?? 'unknown-model',
      promptText,
      promptBytes,
      systemBlockBytes,
      ccVersion,
      ccEntrypoint,
      ccAttestation,
      ccWorkload,
      toolsSha256: nativeTools !== undefined ? sha256(JSON.stringify(nativeTools)) : null,
      toolCount: nativeTools?.length ?? null,
      toolsJson: nativeTools !== undefined ? JSON.stringify(nativeTools, null, 2) : null,
      messagesJson: messages !== undefined ? JSON.stringify(messages, null, 2) : null,
      upstream: null,
    }
    candidates.push(candidate)
    log(`proxy: recorded candidate #${candidates.length} model=${candidate.bodyModel} prompt=${candidate.promptBytes}B tools=${candidate.toolCount ?? '?'}`)
    return candidate
  }

  const server = Bun.serve({
    port: options.port ?? 0,
    // Loopback only. The proxy relays whatever credentials arrive, so it must never be reachable off
    // this machine; the default 0.0.0.0 bind would make it an open relay to the API.
    hostname: '127.0.0.1',
    // A capture run is a single short request; the default 10s idle window can cut long completions.
    idleTimeout: 240,
    async fetch(request) {
      const url = new URL(request.url)
      const hasBody = request.method !== 'GET' && request.method !== 'HEAD'
      const requestBody = hasBody ? await request.arrayBuffer() : undefined

      let candidate: PromptCandidate | null = null
      if (url.pathname === MESSAGES_PATHNAME && requestBody && requestBody.byteLength > 0) {
        sawMessages = true
        messageCount += 1
        candidate = recordCandidate(requestBody)
      }

      // Forward verbatim: the CLI's own credentials do the talking. Only framing headers are adjusted,
      // plus `accept-encoding: identity` so the relayed body needs no decompression on either hop.
      const forwardedHeaders = new Headers(request.headers)
      for (const header of REQUEST_HEADERS_TO_DROP) forwardedHeaders.delete(header)
      forwardedHeaders.set('accept-encoding', 'identity')

      let upstream: Response
      try {
        upstream = await fetch(`${UPSTREAM_ORIGIN}${url.pathname}${url.search}`, {
          method: request.method,
          headers: forwardedHeaders,
          body: requestBody && requestBody.byteLength > 0 ? requestBody : undefined,
          redirect: 'manual',
        })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (candidate) {
          candidate.upstream = {
            status: 0,
            errorType: 'transport_error',
            errorMessage: message,
            servedModel: null,
            transportError: message,
          }
        }
        return new Response(`capture proxy: upstream unreachable (${message})`, { status: HTTP_BAD_GATEWAY })
      }

      const responseHeaders = new Headers(upstream.headers)
      for (const header of RESPONSE_HEADERS_TO_DROP) responseHeaders.delete(header)

      if (!candidate || !upstream.body) {
        if (candidate) {
          candidate.upstream = {
            status: upstream.status,
            errorType: null,
            errorMessage: null,
            servedModel: null,
            transportError: null,
          }
        }
        return new Response(upstream.body, { status: upstream.status, headers: responseHeaders })
      }

      // Tee so the client gets an untouched stream while we read the verdict out of the copy.
      const [toClient, toInspector] = upstream.body.tee()
      const recorded = candidate
      const inspection = inspectResponse(toInspector, upstream.status)
        .then(outcome => {
          recorded.upstream = outcome
          log(`proxy: upstream settled status=${outcome.status} served=${outcome.servedModel ?? '?'} for ${recorded.promptBytes}B candidate`)
        })
        .catch(() => {
          recorded.upstream = {
            status: upstream.status,
            errorType: null,
            errorMessage: null,
            servedModel: null,
            transportError: null,
          }
        })
      pendingInspections.add(inspection)
      void inspection.finally(() => pendingInspections.delete(inspection))

      return new Response(toClient, { status: upstream.status, headers: responseHeaders })
    },
  })

  // Largest first: the harness prompt dwarfs the probes sharing the run.
  const largestFirst = () => [...candidates].sort((left, right) => right.promptBytes - left.promptBytes)

  return {
    baseUrl: `http://127.0.0.1:${server.port}`,
    best: () => largestFirst()[0] ?? null,
    all: largestFirst,
    sawMessagesRequest: () => sawMessages,
    messagesSeen: () => messageCount,
    async stop() {
      await Promise.allSettled([...pendingInspections])
      await server.stop(true)
    },
  }
}
