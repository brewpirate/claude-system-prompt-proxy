// The run record — the single schema shared by the markdown frontmatter, the manifest, and the resume
// logic. Every capture attempt produces one, whether or not a prompt file was written, so an excluded
// run leaves evidence rather than a silent gap.

import { z } from 'zod'

/**
 * Why a run produced no usable capture. Each value is a distinct falsification of the claim
 * "this file is the prompt CLI version V composes for model M".
 */
export const ExclusionReason = z.enum([
  // The API rejected the model outright (404 not_found_error): it does not exist, or this account has no
  // access. The CLI still composed and sent a prompt for it, and that prompt is not attributable.
  'model-unavailable',
  // The API refused for some other reason (auth, rate limit, overload). Nothing about the model is proven.
  'upstream-error',
  // The request never reached the API, so nothing confirms the model exists.
  'transport-error',
  // The API served a different model than the request asked for.
  'model-substituted',
  // The CLI itself resolved the requested id to an unrelated model before sending.
  'model-remapped',
  // The CLI never sent a system prompt: it failed, refused, or was killed by the timeout.
  'no-prompt-captured',
])
export type ExclusionReason = z.infer<typeof ExclusionReason>

export const CaptureStatus = z.enum(['captured', 'excluded'])
export type CaptureStatus = z.infer<typeof CaptureStatus>

export const RunRecord = z.strictObject({
  status: CaptureStatus,
  /** ISO-8601 UTC instant the run finished. */
  captureDate: z.iso.datetime(),
  /** Version of the Claude Code CLI that composed the prompt, as reported by `claude --version`. */
  cliVersion: z.string().min(1),
  /** The `--model` argument as given: may be a concrete id or an alias such as `opus`. */
  requestedModel: z.string().min(1),
  /** The concrete model id the CLI put in the request body. Null when nothing was sent. */
  modelId: z.string().min(1).nullable(),
  /** The model the API reported serving (`message_start.model`). Null when the call never succeeded. */
  servedModel: z.string().min(1).nullable(),
  /** `cc_version` from the harness billing header — finer-grained than the npm version. */
  ccVersion: z.string().min(1).nullable(),
  /** `cc_entrypoint` (`cli`, `sdk-cli`, …). Prompts from different entrypoints are NOT comparable. */
  ccEntrypoint: z.string().min(1).nullable(),
  promptBytes: z.number().int().nonnegative(),
  /**
   * Byte length of each system block as sent, billing header excluded. Preserves the wire partition
   * (prefix / static / dynamic) that the flattened body erases. Null on records from older tool
   * versions and on runs where nothing was sent.
   */
  systemBlockBytes: z.array(z.number().int().nonnegative()).nullable().default(null),
  /** SHA-256 of the request's tool definitions JSON — the second instruction channel. */
  toolsSha256: z.string().length(64).nullable().default(null),
  toolCount: z.number().int().nonnegative().nullable().default(null),
  /** True when the billing header carried a `cch=` attestation token (NATIVE_CLIENT_ATTESTATION). */
  ccAttestation: z.boolean().nullable().default(null),
  /** `cc_workload` from the billing header, when present. */
  ccWorkload: z.string().min(1).nullable().default(null),
  /** SHA-256 of the prompt body, so an unchanged prompt is provable without a diff. */
  promptSha256: z.string().length(64).nullable(),
  /** HTTP status of the request that carried the prompt. 0 means the request never left the proxy. */
  upstreamStatus: z.number().int().nonnegative().nullable(),
  exclusionReason: ExclusionReason.nullable(),
  /** Human-readable detail for the exclusion, e.g. the API's own error message. */
  exclusionDetail: z.string().nullable(),
  /** Path of the written markdown, relative to the output directory. Null when nothing was written. */
  outputPath: z.string().nullable(),
})
export type RunRecord = z.infer<typeof RunRecord>

/** Identity of a run: one CLI version paired with one requested model. */
export function runKey(record: Pick<RunRecord, 'cliVersion' | 'requestedModel'>): string {
  return `${record.cliVersion}::${record.requestedModel}`
}
