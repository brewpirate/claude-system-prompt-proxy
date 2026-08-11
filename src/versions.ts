// CLI version resolution and isolated installation.
//
// WHY ISOLATED INSTALLS: stepping versions with `npm install -g` would leave the user's own `claude` on
// whatever version the sweep died on, and would need a restore on every interrupt. Each version instead
// lives under `.versions/<v>/` and is invoked from there, so the global binary is never touched.

import { mkdir, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { z } from 'zod'
import { PACKAGE_NAME, type VersionSelection } from './config.ts'

const PublishedVersions = z.array(z.string())

export type ResolvedCli = {
  /** Version as published on npm, or as reported by the CLI for an on-PATH install. */
  version: string
  /** Absolute path (or bare `claude`) to invoke. */
  binPath: string
  /** Directory to delete once the version is done, when installs are not being kept. */
  installDir: string | null
}

/** `claude --version` prints `2.1.223 (Claude Code)`; take the version and drop the product name. */
export async function readCliVersion(binPath: string): Promise<string> {
  const result = Bun.spawnSync([binPath, '--version'], { stdout: 'pipe', stderr: 'pipe' })
  const version = result.stdout.toString().trim().match(/^(\d+\.\d+\.\d+[^\s]*)/)?.[1]
  if (version === undefined) {
    throw new Error(`could not read a version from \`${binPath} --version\` (${result.stdout.toString().trim()})`)
  }
  return version
}

async function listPublishedVersions(): Promise<string[]> {
  const result = Bun.spawnSync(['npm', 'view', PACKAGE_NAME, 'versions', '--json'], {
    stdout: 'pipe',
    stderr: 'pipe',
  })
  if (result.exitCode !== 0) {
    throw new Error(`npm could not list versions of ${PACKAGE_NAME}: ${result.stderr.toString().trim()}`)
  }
  const parsed = PublishedVersions.safeParse(JSON.parse(result.stdout.toString()))
  if (!parsed.success) throw new Error(`unexpected \`npm view\` output: ${z.prettifyError(parsed.error)}`)
  return parsed.data
}

/** Numeric-segment comparison; `1.0.20` must sort above `1.0.6`, which a lexical sort gets wrong. */
export function compareVersions(left: string, right: string): number {
  const leftParts = left.split(/[.-]/)
  const rightParts = right.split(/[.-]/)
  for (let index = 0; index < Math.max(leftParts.length, rightParts.length); index += 1) {
    const leftPart = leftParts[index] ?? ''
    const rightPart = rightParts[index] ?? ''
    const leftNumber = Number(leftPart)
    const rightNumber = Number(rightPart)
    const bothNumeric = Number.isFinite(leftNumber) && Number.isFinite(rightNumber) && leftPart !== '' && rightPart !== ''
    const difference = bothNumeric ? leftNumber - rightNumber : leftPart.localeCompare(rightPart)
    if (difference !== 0) return difference
  }
  return 0
}

/**
 * Every `stride`-th published version at or above `minVersion`, oldest first, always including the
 * newest. Pure, and separated from the npm lookup so the selection rules are checkable offline.
 */
export function strideVersions(published: string[], stride: number, minVersion: string): string[] {
  const sorted = [...published].sort(compareVersions)
  const newest = sorted.at(-1)
  if (newest === undefined) throw new Error('no published versions to select from')

  // Floor first, then stride, so the floor decides which versions the stride walks rather than hoping
  // the two happen to align.
  const eligible = sorted.filter(version => compareVersions(version, minVersion) >= 0)
  if (eligible.length === 0) throw new Error(`no published versions at or above ${minVersion}`)

  const selected = eligible.filter((_, index) => index % stride === 0)
  // The newest version is the one people actually run; a sweep that skips it is close to useless.
  if (!selected.includes(newest)) selected.push(newest)
  return selected
}

/** The versions a selection expands to, oldest first. */
export async function selectVersions(selection: VersionSelection): Promise<string[]> {
  if (selection.kind === 'installed') return []
  if (selection.kind === 'explicit') return [...selection.versions].sort(compareVersions)

  const published = (await listPublishedVersions()).sort(compareVersions)
  const newest = published.at(-1)
  if (newest === undefined) throw new Error(`${PACKAGE_NAME} has no published versions`)
  if (selection.kind === 'latest') return [newest]
  return strideVersions(published, selection.stride, selection.minVersion)
}

/**
 * Make a runnable CLI for `version`, installing it under `installRoot` if it is not already there.
 * Idempotent: an interrupted sweep reuses whatever it already installed.
 */
export async function ensureCli(version: string, installRoot: string): Promise<ResolvedCli> {
  const installDir = resolve(installRoot, version)
  const binPath = join(installDir, 'node_modules', '.bin', 'claude')

  if (!(await Bun.file(binPath).exists())) {
    await mkdir(installDir, { recursive: true })
    const install = Bun.spawnSync(['npm', 'install', '--prefix', installDir, `${PACKAGE_NAME}@${version}`], {
      stdout: 'pipe',
      stderr: 'pipe',
    })
    if (install.exitCode !== 0) {
      await Bun.write(join(installDir, 'install.log'), install.stderr.toString())
      throw new Error(`npm install ${PACKAGE_NAME}@${version} failed (see ${join(installDir, 'install.log')})`)
    }
  }

  return { version, binPath, installDir }
}

export async function removeInstall(cli: ResolvedCli): Promise<void> {
  if (cli.installDir === null) return
  await rm(cli.installDir, { recursive: true, force: true })
}
