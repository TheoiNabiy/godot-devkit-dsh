/**
 * Managed interactive instances, keyed by project rather than by port, with a
 * port plan that keeps two projects running side by side.
 *
 * Ownership rule: a port that already answers belongs to someone else (an
 * editor-launched run, or a previous session). It is adopted only when it
 * reports the same project; otherwise the call fails instead of driving the
 * wrong game. Only handles this module started are ever terminated, and an
 * adopted instance never exposes a console here.
 */
import { createServer } from 'node:net'
import { request, waitUntilReady } from './bridge.js'

/** @type {Map<string, {port: number, project: string, handle: any, owned: boolean, startedAt: number, exited: boolean}>} */
const managed = new Map()
/** @type {Map<number, string>} */
const byPort = new Map()

/** @type {Map<string, {stdout: number, stderr: number}>} */
const cursors = new Map()

/** A usable TCP port, or the fallback when the value is out of range. */
export function normalizePort(value, fallback = 9090) {
  const port = Number(value)
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : fallback
}

/** Deterministic first port for a project, stable across restarts. */
export function preferredPort(key, base = 9090, spread = 32) {
  const start = normalizePort(base)
  const maxSpan = 65536 - start
  const span = Math.max(1, Math.min(256, Number(spread) || 32, maxSpan))
  let hash = 2166136261
  for (let index = 0; index < String(key).length; index++) {
    hash ^= String(key).charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return start + ((hash >>> 0) % span)
}

/**
 * Choose a port for a project: adopt one that already answers for the same
 * project, otherwise take the first free one from the preferred range.
 * @param {object} spec
 * @param {string} spec.project - absolute project directory.
 * @param {string} spec.key - project identity.
 * @param {number} [spec.pinned] - port pinned in godot-devkit.json.
 * @param {number} [spec.base] - first port of the range.
 * @param {number} [spec.spread] - size of the range.
 * @param {Set<number>} [spec.exclude] - ports that already failed to start.
 * @returns {Promise<{ok: boolean, port?: number, external?: boolean, error?: string}>}
 */
export async function planPort({ project, key, pinned, base = 9090, spread = 32, exclude = new Set() }) {
  const start = normalizePort(base)
  const maxSpan = 65536 - start
  const span = Math.max(1, Math.min(256, Number(spread) || 32, maxSpan))
  const ports = []
  const push = (port) => {
    if (!ports.includes(port)) ports.push(port)
  }
  if (pinned) {
    push(pinned)
  } else {
    const preferred = preferredPort(key, start, span)
    push(preferred)
    // An editor-launched run still listens on the base port; check it before
    // starting a second instance of the same project.
    push(start)
    for (let index = 0; index < span; index++) push(start + ((preferred - start + index) % span))
  }
  for (const port of ports) {
    if (exclude.has(port)) continue
    const owner = byPort.get(port)
    if (owner && owner !== key) continue
    const existing = managed.get(key)
    if (existing && existing.port === port && !existing.exited) return { ok: true, port, external: false }
    const probe = await request(port, 'ping', {}, 700)
    if (probe.ok) {
      const holder = projectOf(probe.result)
      if (holder && samePath(holder, project)) return { ok: true, port, external: true }
      continue
    }
    if (!probe.unreachable) continue
    if (await isPortFree(port)) return { ok: true, port, external: false }
  }
  return {
    ok: false,
    error: pinned
      ? `the pinned bridge port ${pinned} is already taken; free it or change "port" in godot-devkit.json`
      : `no free bridge port in ${start}..${start + span - 1}; free one or raise the port option`,
  }
}

/**
 * Start an interactive instance, or adopt one that already answers for the same project.
 * @param {object} spec
 * @param {any} spec.subprocess - subprocess service.
 * @param {string} spec.godot - resolved executable.
 * @param {string} spec.project - absolute project directory.
 * @param {string} spec.key - project identity.
 * @param {number} spec.port - bridge port.
 * @param {string[]} spec.args - engine arguments.
 * @param {number} spec.waitMs - readiness deadline.
 * @param {AbortSignal} [spec.signal]
 * @returns {Promise<object>}
 */
export async function startInstance({ subprocess, godot, project, key, port, args, waitMs, signal }) {
  const running = managed.get(key)
  if (running && !running.exited) {
    return { ok: true, port: running.port, external: false, adopted: false, reused: true, project }
  }
  if (running) forget(key)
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
    managed.set(key, { port, project, handle: null, owned: false, engine: '', startedAt: Date.now(), exited: false })
    byPort.set(port, key)
    return { ok: true, port, external: true, adopted: true, detail: existing.result, project }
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
  const entry = { port, project, handle, owned: true, engine: godot, startedAt: Date.now(), exited: false }
  handle.done.then(
    () => {
      entry.exited = true
    },
    () => {
      entry.exited = true
    },
  )
  managed.set(key, entry)
  byPort.set(port, key)
  return { ok: true, port, external: false, adopted: false, project }
}

/**
 * Read whatever the managed instance wrote since the previous call.
 * @param {string} key - project identity.
 * @returns {{ ok: boolean, alive?: boolean, stdout?: string, stderr?: string, dropped?: boolean, error?: string }}
 */
export function readNewOutput(key) {
  const entry = managed.get(key)
  if (!entry) return { ok: false, error: 'no live instance for this project; start one with godot_run { background: true }' }
  if (!entry.owned || !entry.handle) {
    return { ok: false, error: 'this instance was started outside this session, so its console is not available here' }
  }
  const cursor = cursors.get(key) || { stdout: 0, stderr: 0 }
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
  cursors.set(key, cursor)
  return {
    ok: true,
    alive: !entry.exited,
    stdout: stdout.text,
    stderr: stderr.text,
    dropped: stdout.lossy || stderr.lossy,
  }
}

/**
 * Stop the instance this process started for a project.
 * @param {string} key - project identity.
 * @returns {Promise<{ ok: boolean, error?: string }>}
 */
export async function stopInstance(key) {
  const entry = managed.get(key)
  if (!entry) return { ok: false, error: 'no live instance for this project; nothing to stop' }
  if (!entry.owned || !entry.handle) {
    return { ok: false, error: 'the instance was started outside this session; it is not terminated here' }
  }
  entry.handle.terminate()
  await settle(entry.handle)
  forget(key)
  return { ok: true }
}

/** Terminate every managed instance; used on plugin disposal. */
export async function stopAll() {
  const keys = [...managed.keys()].filter((key) => managed.get(key).owned)
  await Promise.all(keys.map((key) => stopInstance(key)))
}

/** The managed instance for a project, if any. */
export function instanceFor(key) {
  const entry = managed.get(key)
  return entry && !entry.exited ? entry : null
}

/** Ports currently managed by this process, one row per project. */
export function instanceIndex() {
  return [...managed.values()].map(({ port, project, startedAt, exited }) => ({
    port,
    project,
    started_at: startedAt,
    alive: !exited,
  }))
}

/** Compare two absolute paths the way the host platform does. */
export function samePath(a, b) {
  const fold = process.platform === 'win32' || process.platform === 'darwin'
  const normal = (value) => {
    let out = String(value)
    if (process.platform === 'win32') out = out.replace(/\\/g, '/')
    out = out.replace(/\/+$/, '')
    return fold ? out.toLowerCase() : out
  }
  return normal(a) === normal(b)
}

function forget(key) {
  const entry = managed.get(key)
  if (entry) byPort.delete(entry.port)
  managed.delete(key)
  cursors.delete(key)
}

function projectOf(result) {
  if (!result || typeof result !== 'object') return ''
  return typeof result.project === 'string' ? result.project : ''
}

function isPortFree(port) {
  return new Promise((resolve) => {
    const server = createServer()
    let settled = false
    const finish = (free) => {
      if (settled) return
      settled = true
      try {
        server.close()
      } catch {
        // already closed
      }
      resolve(free)
    }
    server.once('error', () => finish(false))
    server.listen({ host: '127.0.0.1', port, exclusive: true }, () => finish(true))
  })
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
