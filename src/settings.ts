// Central settings — every path and shared default the scripts use. This is the ONE place to move
// an output directory.
//
// Two anchoring styles, kept deliberately:
// - Capture trees and installs are CWD-RELATIVE: the capture tool runs inside the docker sandbox
//   with the repo mounted at its cwd, and every analyzer accepts an explicit directory argument
//   that overrides the default.
// - Docs and corpus artifacts are REPO-ANCHORED (resolved from this file's location): generators
//   must land in this repo's tree regardless of the invoking cwd.
//
// Every value is overridable per-invocation with its SPP_* environment variable — useful for
// experiments and probe runs that must not touch the real trees.

/** Resolve a repo-root-relative path independent of the invoking cwd. */
function repoPath(relative: string): string {
  return new URL(`../${relative}`, import.meta.url).pathname
}

function env(key: string, fallback: string): string {
  return process.env[key] ?? fallback
}

export const settings = {
  /** The sdk-cli (`-p`) capture tree — byte-exact evidence, written only by the capture tool. */
  sdkTree: env('SPP_SDK_TREE', './capture/sdk'),
  /** The interactive (cli) capture tree — a SEPARATE corpus, never mixed with the sdk tree. */
  cliTree: env('SPP_CLI_TREE', './capture/cli'),
  /** Isolated per-version CLI installs made by version sweeps. */
  installRoot: env('SPP_INSTALL_ROOT', '.versions'),

  /** Generated docs (regenerate, don't edit). */
  docsModelsDir: env('SPP_DOCS_MODELS_DIR', repoPath('docs/models')),
  docsVersionsDir: env('SPP_DOCS_VERSIONS_DIR', repoPath('docs/versions')),
  docsToolsDir: env('SPP_DOCS_TOOLS_DIR', repoPath('docs/tools')),
  toolsDoc: env('SPP_TOOLS_DOC', repoPath('docs/tools.md')),
  correctionsDoc: env('SPP_CORRECTIONS_DOC', repoPath('docs/corrections.md')),
  launchesDoc: env('SPP_LAUNCHES_DOC', repoPath('docs/launches.md')),
  watchDoc: env('SPP_WATCH_DOC', repoPath('docs/watch.md')),
  releasesDoc: env('SPP_RELEASES_DOC', repoPath('docs/releases.md')),

  /** Corpus artifacts. research.db is disposable (delete and rebuild freely); versions.json is the
   * npm publish-date map the releases generator refreshes. */
  corpusDb: env('SPP_CORPUS_DB', repoPath('corpus/research.db')),
  versionsJson: env('SPP_VERSIONS_JSON', repoPath('corpus/versions.json')),
  changelogCache: env('SPP_CHANGELOG_CACHE', repoPath('.local/CHANGELOG.md')),

  /** The external corpus of statically-extracted prompt strings, validated against our wire captures.
   * A local clone under .local/ rather than a vendored copy: it is upstream evidence, and pinning it
   * into this tree would make their history look like ours. */
  fragmentsRepo: env('SPP_FRAGMENTS_REPO', 'https://github.com/Piebald-AI/claude-code-system-prompts.git'),
  fragmentsCache: env('SPP_FRAGMENTS_CACHE', repoPath('.local/claude-code-system-prompts')),
  fragmentsDoc: env('SPP_FRAGMENTS_DOC', repoPath('docs/fragments.md')),
} as const
