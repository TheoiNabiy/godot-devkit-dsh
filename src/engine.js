/**
 * Process channel: locate the engine, build an explicit argv, run it to
 * completion under a deadline, and normalise what came back.
 *
 * Nothing here interprets engine semantics beyond a small, tolerant scanner for
 * the error lines Godot prints; callers own what a run means.
 */
import { existsSync, statSync } from 'node:fs'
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
  const abort = () => controller.abort()
  if (signal) {
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
  }
  const timer = setTimeout(abort, Math.max(1, timeoutMs))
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
    if (signal) signal.removeEventListener('abort', abort)
    return failure(String((error && error.message) || error), Date.now() - started)
  }
  try {
    outcome = await handle.done
  } catch (error) {
    spawnError = String((error && error.message) || error)
  }
  const timedOut = controller.signal.aborted
  try {
    if (timedOut) handle.terminate()
    await handle.waitForExit()
  } catch {
    // A provider that cannot prove quiescence still leaves collected output readable.
  }
  clearTimeout(timer)
  if (signal) signal.removeEventListener('abort', abort)

  const stdout = readTail(handle, 'stdout')
  const stderr = readTail(handle, 'stderr')
  const exitCode = outcome && typeof outcome.exitCode === 'number' ? outcome.exitCode : null
  return {
    ok: !timedOut && !spawnError && exitCode === 0,
    exit_code: exitCode,
    signal: outcome ? outcome.signal : null,
    timed_out: timedOut,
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
  // res://x.gd:12 - Parse Error: message
  /(?<file>[^\s()"']+\.(?:gd|cs)):(?<line>\d+)\s+-\s+(?<message>.+)/gm,
  // at: GDScript::reload (res://x.gd:12) preceded by a WARNING/SCRIPT ERROR line
  /(?:SCRIPT ERROR|WARNING|ERROR):\s*(?<head>[^\n]+)\n\t*at:\s*[^(]*\((?<file>[^()]*?\.(?:gd|cs)):(?<line>\d+)\)/gm,
  // file.gd:12: message (dotnet / generic)
  /(?<file>[^\s()"']+\.(?:gd|cs)):(?<line>\d+):\s*(?:error|warning)?\s*(?<message>.+)/gim,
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
  const stripped = raw.trim().replace(/^res:\/\//, '')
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
