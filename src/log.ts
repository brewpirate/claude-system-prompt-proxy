// Run log — the full-verbosity capture stream, appended to a file in the output directory so a
// running sweep can be watched (tail -f) and post-mortemed without depending on what happened to be
// on screen. The file always receives debug-level detail; the --debug flag only controls the
// terminal. appendFileSync per line: crash-durable and trivially cheap at this volume (a few
// lines per second at worst).

import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

let logPath: string | null = null

/** Points the run log at `<outDir>/capture.log` and marks the run boundary. */
export function initRunLog(path: string, argv: string[]): void {
  mkdirSync(dirname(path), { recursive: true })
  logPath = path
  logLine(`===== run started: ${argv.join(' ')}`)
}

/** Appends one timestamped line. No-op until initRunLog — unit tests stay file-free. */
export function logLine(text: string): void {
  if (logPath === null) return
  appendFileSync(logPath, `[${new Date().toISOString()}] ${text}\n`)
}
