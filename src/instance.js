/**
 * Managed interactive instances, keyed by bridge port.
 *
 * Ownership rule: a port that already answers belongs to someone else (an
 * editor-launched run, or a previous session). It is adopted only when it
 * reports the same project; otherwise the call fails instead of driving the
 * wrong game. Only handles this module started are ever terminated.
 */
import { request, waitUntilReady } from './bridge.js'

/** @type {Map<number, { handle: any, project: string, startedAt: number }>} */
const managed = new Map()

/**
 * Start an interactive instance, or adopt one that already answers for the same project.
 * @param {object} spec
 * @param {any} spec.subprocess - subprocess service.
 * @param {string} spec.godot - resolved executable.
 * @param {string} spec.project - absolute project directory.
 * @param {number} spec.port - bridge port.
 * @param {string[]} spec.args - engine arguments.
 * @param {number} spec.waitMs - readiness deadline.
 * @param {AbortSignal} [spec.signal]
 * @returns {Promise<object>}
 */
export async function startInstance({ subprocess, godot, project, port, args, waitMs, signal }) {
  const existing = await request(port, 'ping', {}, 1500)
  if (existing.ok) {
    const holder = projectOf(existing.result)
    if (holder && !samePath(holder, project)) {
      return {
        ok: false,
        port,
        error: `port ${port} is already used by another project: ${holder}`,
        holder,
      }
    }
    return { ok: true, port, external: true, adopted: true, detail: existing.result }
  }
  const env = { GODOT_DEVKIT_PORT: String(port) }
  let handle
  try {
    handle = subprocess.spawn({
      argv: [godot, ...args],
      cwd: project,
      stdio: {
        stdin: 'ignore',
        stdout: { maxBytes: 64 * 1024 },
        stderr: { maxBytes: 64 * 1024 },
      },
      graceMs: 4000,
      env,
      ...(signal ? { signal } : {}),
    })
  } catch (error) {
    return { ok: false, error: `cannot start Godot: ${String((error && error.message) || error)}` }
  }
  const ready = await waitUntilReady(port, waitMs, signal)
  if (!ready) {
    const stderr = tail(handle, 'stderr')
    const stdout = tail(handle, 'stdout')
    handle.terminate()
    await settle(handle)
    return {
      ok: false,
      port,
      error: `the bridge did not answer on 127.0.0.1:${port} within ${waitMs} ms`,
      stdout: truncate(stdout),
      stderr: truncate(stderr),
    }
  }
  managed.set(port, (() => {
    const entry = { handle, project, startedAt: Date.now(), exited: false }
    handle.done.then(() => { entry.exited = true }, () => { entry.exited = true })
    return entry
  })())
  return { ok: true, port, external: false, adopted: false, project }
}

/** Read cursors for incremental console reads, one per port. */
const cursors = new Map()

/**
 * Read whatever the managed instance wrote since the previous call.
 * @param {number} port
 * @returns {{ ok: boolean, alive?: boolean, stdout?: string, stderr?: string, dropped?: boolean, error?: string }}
 */
export function readNewOutput(port) {
  const entry = managed.get(port)
  if (!entry) {
    return { ok: false, error: `no instance started by this session on port ${port}` }
  }
  const cursor = cursors.get(port) || { stdout: 0, stderr: 0 }
  const read = (stream) => {
    try {
      const result = entry.handle.collected[stream].readFrom(cursor[stream])
      cursor[stream] = result.nextOffset
      return { text: result.text || '', lossy: Boolean(result.lossy) }
    } catch {
      return { text: '', lossy: false }
    }
  }
  const stdout = read('stdout')
  const stderr = read('stderr')
  cursors.set(port, cursor)
  return {
    ok: true,
    alive: !entry.exited,
    stdout: stdout.text,
    stderr: stderr.text,
    dropped: stdout.lossy || stderr.lossy,
  }
}

/**
 * Stop the instance this process started on that port.
 * @param {number} port
 * @returns {Promise<{ ok: boolean, error?: string }>}
 */
export async function stopInstance(port) {
  const entry = managed.get(port)
  if (!entry) return { ok: false, error: `no instance started by this session on port ${port}` }
  entry.handle.terminate()
  await settle(entry.handle)
  managed.delete(port)
  return { ok: true }
}

/** Terminate every managed instance; used on plugin disposal. */
export async function stopAll() {
  const ports = [...managed.keys()]
  await Promise.all(ports.map((port) => stopInstance(port)))
}

/** Ports currently managed by this process. */
export function managedPorts() {
  return [...managed.keys()]
}

/** Compare two absolute paths the way the host platform does. */
export function samePath(a, b) {
  const normal = (value) =>
    String(value).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  return normal(a) === normal(b)
}

function projectOf(result) {
  if (!result || typeof result !== 'object') return ''
  return typeof result.project === 'string' ? result.project : ''
}

function settle(handle) {
  return Promise.resolve()
    .then(() => handle.waitForExit())
    .catch(() => undefined)
}

function tail(handle, stream) {
  try {
    const read = handle.collected[stream].readFrom(0)
    return read.text || ''
  } catch {
    return ''
  }
}

function truncate(text) {
  if (!text || text.length <= 4000) return text
  return '…' + text.slice(-4000)
}
