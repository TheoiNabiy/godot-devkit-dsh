/**
 * Process channel: locate the engine, build an explicit argv, run it to
 * completion under a deadline, and normalise what came back.
 *
 * Nothing here interprets engine semantics beyond a small, tolerant scanner for
 * the error lines Godot prints; callers own what a run means.
 */
import { existsSync, readdirSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'

/** Bytes kept per stream in memory; the tail is what usually explains a failure. */
export const STREAM_TAIL_BYTES = 96 * 1024
const DEFAULT_GRACE_MS = 4000

/**
 * Resolve the project directory from an explicit path or a session directory.
 * Walks up to the nearest directory holding project.godot so a file or a
 * subdirectory is accepted.
 * @param {string} [input] - explicit path, or undefined for the fallback.
 * @param {string} fallback - session working directory.
 * @returns {{ ok: true, project: string } | { ok: false, error: string }}
 */
export function resolveProject(input, fallback) {
  const start = input ? (isAbsolute(input) ? input : resolve(fallback, input)) : fallback
  let dir = start
  try {
    if (existsSync(start) && statSync(start).isFile()) dir = dirname(start)
  } catch {
    return { ok: false, error: `cannot read path: ${start}` }
  }
  for (let i = 0; i < 40; i++) {
    if (existsSync(join(dir, 'project.godot'))) return { ok: true, project: dir }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return { ok: false, error: `no project.godot at or above ${start}` }
}

/**
 * Build the engine argv. `--script` and `--path` are mutually exclusive with a
 * main scene, so the caller passes at most one target.
 * @param {object} spec
 * @param {string} spec.project - absolute project directory.
 * @param {string} [spec.script] - project-relative script path.
 * @param {string} [spec.scene] - project-relative scene path.
 * @param {number} [spec.frames] - quit after N frames.
 * @param {string[]} [spec.args] - user arguments, passed after `--`.
 * @returns {string[]} arguments (without the executable).
 */
export function buildRunArgs({ project, script, scene, frames, args }) {
  const argv = ['--headless', '--path', project]
  if (script) argv.push('--script', toRes(script))
  else if (scene) argv.push(toRes(scene))
  if (Number.isInteger(frames) && frames > 0) argv.push('--quit-after', String(frames))
  if (Array.isArray(args) && args.length > 0) argv.push('--', ...args.map(String))
  return argv
}

/**
 * Build argv for an interactive run. No `--headless`: the caller wants a window
 * and a live viewport for observation.
 * @param {object} spec
 * @param {string} spec.project
 * @param {string} [spec.scene]
 * @param {string[]} [spec.args]
 * @returns {string[]}
 */
export function buildPlayArgs({ project, scene, args }) {
  const argv = ['--path', project]
  if (scene) argv.push(toRes(scene))
  if (Array.isArray(args) && args.length > 0) argv.push('--', ...args.map(String))
  return argv
}

/** Convert a project-relative path to a res:// path (absolute paths pass through). */
export function toRes(path) {
  if (/^res:\/\//.test(path) || /^[A-Za-z]:[\\/]/.test(path) || path.startsWith('/')) return path
  return 'res://' + String(path).replace(/^\.?[\\/]+/, '').replace(/\\/g, '/')
}

/**
 * Run one engine invocation to completion.
 * @param {object} options
 * @param {import('@deepseek-ai/dsh-subprocess').SubprocessRuntime} options.subprocess - service.
 * @param {string[]} options.argv - executable first.
 * @param {string} options.cwd - working directory.
 * @param {number} options.timeoutMs - deadline before terminate.
 * @param {AbortSignal} [options.signal] - caller cancellation.
 * @returns {Promise<object>} normalised outcome.
 */
export async function runBounded({ subprocess, argv, cwd, timeoutMs, signal }) {
  const started = Date.now()
  const controller = new AbortController()
  let timedOut = false
  let cancelled = false
  const abort = () => controller.abort()
  const cancel = () => {
    cancelled = true
    abort()
  }
  if (signal) {
    if (signal.aborted) cancel()
    else signal.addEventListener('abort', cancel, { once: true })
  }
  const timer = setTimeout(() => {
    timedOut = true
    abort()
  }, Math.max(1, timeoutMs))
  let handle
  let outcome
  let spawnError
  try {
    handle = subprocess.spawn({
      argv,
      cwd,
      stdio: {
        stdin: 'ignore',
        stdout: { maxBytes: STREAM_TAIL_BYTES },
        stderr: { maxBytes: STREAM_TAIL_BYTES },
      },
      graceMs: DEFAULT_GRACE_MS,
      signal: controller.signal,
    })
  } catch (error) {
    clearTimeout(timer)
    if (signal) signal.removeEventListener('abort', cancel)
    return failure(String((error && error.message) || error), Date.now() - started)
  }
  try {
    outcome = await handle.done
  } catch (error) {
    spawnError = String((error && error.message) || error)
  }
  const timedOutFlag = timedOut
  const cancelledFlag = cancelled
  try {
    if (timedOutFlag || cancelledFlag) handle.terminate()
    await handle.waitForExit()
  } catch {
    // A provider that cannot prove quiescence still leaves collected output readable.
  }
  clearTimeout(timer)
  if (signal) signal.removeEventListener('abort', cancel)

  const stdout = readTail(handle, 'stdout')
  const stderr = readTail(handle, 'stderr')
  const exitCode = outcome && typeof outcome.exitCode === 'number' ? outcome.exitCode : null
  return {
    ok: !timedOutFlag && !cancelledFlag && !spawnError && exitCode === 0,
    exit_code: exitCode,
    signal: outcome ? outcome.signal : null,
    timed_out: timedOutFlag,
    cancelled: cancelledFlag,
    duration_ms: Date.now() - started,
    stdout: stdout.text,
    stderr: stderr.text,
    truncated: stdout.truncated || stderr.truncated,
    errors: parseScriptErrors(`${stderr.text}\n${stdout.text}`),
    ...(spawnError ? { spawn_error: spawnError } : {}),
  }
}

function failure(message, durationMs) {
  return {
    ok: false,
    exit_code: null,
    signal: null,
    timed_out: false,
    cancelled: false,
    duration_ms: durationMs,
    stdout: '',
    stderr: '',
    truncated: false,
    errors: [],
    spawn_error: message,
  }
}

function readTail(handle, stream) {
  const reader = handle && handle.collected ? handle.collected[stream] : undefined
  if (!reader) return { text: '', truncated: false }
  try {
    const read = reader.readFrom(0)
    return { text: read.text || '', truncated: Boolean(read.lossy) }
  } catch {
    return { text: '', truncated: false }
  }
}

const ERROR_PATTERNS = [
  // res://a path/x.gd:12 - Parse Error: message
  /^[ \t]*(?<file>[^()"'\n]+?\.(?:gd|cs)):(?<line>\d+)\s+-\s+(?<message>.+)/gm,
  // at: GDScript::reload (res://x.gd:12) preceded by a WARNING/SCRIPT ERROR line
  /(?:SCRIPT ERROR|WARNING|ERROR):\s*(?<head>[^\n]+)\n[ \t]*at:\s*[^(]*\((?<file>[^()]*?\.(?:gd|cs)):(?<line>\d+)\)/gm,
  // file.gd:12: message (dotnet / generic)
  /^[ \t]*(?<file>[^()"'\n]+?\.(?:gd|cs)):(?<line>\d+):\s*(?:error|warning)?\s*(?<message>.+)/gim,
]

/**
 * Extract file:line error records from engine output. Tolerant by design: an
 * unrecognised diagnostic stays in the raw text and is never invented here.
 * @param {string} text
 * @returns {Array<{file: string, line: number, message: string}>}
 */
export function parseScriptErrors(text) {
  if (!text || typeof text !== 'string') return []
  const seen = new Set()
  const found = []
  for (const pattern of ERROR_PATTERNS) {
    pattern.lastIndex = 0
    let match
    while ((match = pattern.exec(text)) !== null) {
      const groups = match.groups || {}
      const file = pickFile(groups)
      const line = Number(groups.line || 0)
      const message = cleanMessage(groups.message || groups.head || '')
      if (!file || !line || !message) continue
      const key = `${file}:${line}:${message}`
      if (seen.has(key)) continue
      seen.add(key)
      found.push({ file, line, message })
      if (found.length >= 40) return found
    }
  }
  return found
}

function pickFile(groups) {
  const raw = groups.file
  if (!raw) return ''
  const stripped = raw
    .trim()
    .replace(/^(?:SCRIPT ERROR|WARNING|ERROR|Parse Error):\s*/i, '')
    .replace(/^res:\/\//, '')
  return stripped || ''
}

function cleanMessage(message) {
  return String(message)
    .replace(/\r/g, '')
    .replace(/^\s*(Parse Error|Script Error|ERROR|WARNING):\s*/i, '')
    .trim()
    .slice(0, 400)
}

/**
 * Dotnet-style build argument list for a C# project.
 * @param {string} csproj - absolute path to the .csproj.
 * @returns {string[]}
 */
export function buildDotnetArgs(csproj) {
  return ['build', csproj, '--nologo', '-v', 'quiet', '-clp:NoSummary']
}

/** Import pass: refreshes the global script class cache, .uid files and assets. */
export function buildImportArgs(project) {
  return ['--headless', '--path', project, '--import']
}

const CRASH_CODES = new Set([
  3221225477, // 0xC0000005 access violation
  -1073741819,
  3221225725, // 0xC0000409 stack buffer overrun
  3221225781, // 0xC0000135 DLL not found
  3221226505, // 0xC0000409 / abort
  139, // SIGSEGV
  134, // SIGABRT
  137, // SIGKILL
])

/**
 * Classify one finished run so the caller does not have to guess.
 * @param {{ exit_code: number|null, signal?: string|null, timed_out?: boolean, stderr?: string }} outcome
 * @returns {{ kind: string, hint: string }}
 */
export function classifyRun({ exit_code, signal, timed_out, cancelled, stderr }) {
  if (cancelled) return { kind: 'cancelled', hint: 'the call was cancelled before the run finished' }
  if (timed_out) return { kind: 'timeout', hint: 'raise timeout_ms, or make the run quit with --quit-after or get_tree().quit()' }
  if (signal) return { kind: 'signal', hint: `the process died from ${signal}; read the stderr tail` }
  if (exit_code === 0) return { kind: 'ok', hint: '' }
  if (exit_code === null) return { kind: 'unknown', hint: 'no exit code was reported' }
  if (CRASH_CODES.has(exit_code) || exit_code < 0) {
    return { kind: 'crash', hint: 'the engine crashed rather than reporting a script error; read the stderr tail for the C++ frame' }
  }
  if (/SCRIPT ERROR|Parse Error/i.test(String(stderr || ''))) {
    return { kind: 'script-error', hint: 'fix the reported file:line, then run again' }
  }
  return { kind: 'exit-nonzero', hint: 'the run exited non-zero without a script error line' }
}

const SKIP_DIRS = new Set(['.godot', '.git', 'node_modules', '.import', '.tmp', 'build'])

/**
 * Walk a project and report script freshness, ignoring engine and tool caches.
 * @param {string} project - absolute project directory.
 * @param {number} [limit] - stop after this many files.
 * @returns {{ count: number, newestMs: number, newestFile: string, truncated: boolean }}
 */
export function scanScripts(project, limit = 8000) {
  const stack = [project]
  let count = 0
  let newestMs = 0
  let newestFile = ''
  let seen = 0
  while (stack.length > 0) {
    const dir = stack.pop()
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (seen++ > limit) return { count, newestMs, newestFile, truncated: true }
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) stack.push(join(dir, entry.name))
        continue
      }
      if (!/\.(gd|cs)$/.test(entry.name)) continue
      count++
      try {
        const mtime = statSync(join(dir, entry.name)).mtimeMs
        if (mtime > newestMs) {
          newestMs = mtime
          newestFile = join(dir, entry.name)
        }
      } catch {
        // ignore an unreadable file
      }
    }
  }
  return { count, newestMs, newestFile, truncated: false }
}

/**
 * Decide whether the global class cache needs a refresh before a headless run.
 * A stale cache is what makes `class_name` identifiers unresolved and pushes
 * callers into redundant preload chains.
 * @param {string} project - absolute project directory.
 * @returns {{ needed: boolean, reason: string, cache: string, newestFile?: string }}
 */
export function classCacheState(project, { limit = 8000 } = {}) {
  const cache = join(project, '.godot', 'global_script_class_cache.cfg')
  let cacheMs = 0
  try {
    cacheMs = statSync(cache).mtimeMs
  } catch {
    return { needed: true, reason: 'missing', cache }
  }
  const scripts = scanScripts(project, limit)
  if (scripts.truncated) return { needed: true, reason: 'scan truncated; cache freshness unknown', cache }
  if (scripts.newestMs > cacheMs + 1000) {
    return { needed: true, reason: `newer script: ${scripts.newestFile}`, cache, newestFile: scripts.newestFile }
  }
  return { needed: false, reason: 'fresh', cache }
}

/**
 * Summarise per-script results of a check suite.
 * @param {Array<{ script: string, ok: boolean, exit_code: number|null, duration_ms: number, diagnosis?: { kind: string }, errors?: unknown[] }>} results
 * @returns {{ ok: boolean, total: number, passed: number, failed: number, first_failure: string }}
 */
export function summarizeSuite(results) {
  const failed = results.filter((result) => !result.ok)
  return {
    ok: failed.length === 0,
    total: results.length,
    passed: results.length - failed.length,
    failed: failed.length,
    first_failure: failed.length > 0 ? failed[0].script : '',
  }
}
