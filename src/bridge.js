/**
 * Live channel: a newline-delimited JSON client for the in-game bridge, plus the
 * minimal install/upgrade logic for that one script and its autoload row.
 *
 * The bridge is deliberately tiny and lives under res://addons/, so Godot's
 * default warning rules already exclude it and the file is recognisably
 * third-party. A file without our version marker is never overwritten.
 */
import { connect } from 'node:net'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** First line of every bridge version we own; anything else is foreign. */
export const BRIDGE_MARKER = '# godot-devkit bridge v1'
export const BRIDGE_RELATIVE = 'addons/godot_devkit/bridge.gd'
export const BRIDGE_AUTOLOAD = 'GodotDevkitBridge'

const BRIDGE_SOURCE = fileURLToPath(new URL('../godot/bridge.gd', import.meta.url))

/**
 * Send one command to a running bridge.
 * @param {number} port
 * @param {string} cmd
 * @param {object} [params]
 * @param {number} [timeoutMs]
 * @returns {Promise<{ ok: boolean, result?: unknown, error?: string, unreachable?: boolean }>}
 */
export function request(port, cmd, params = {}, timeoutMs = 15000) {
  return new Promise((resolve) => {
    let settled = false
    let buffer = ''
    const socket = connect({ host: '127.0.0.1', port })
    const finish = (value) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(value)
    }
    const timer = setTimeout(() => finish({ ok: false, error: `no response within ${timeoutMs} ms` }), timeoutMs)
    socket.setEncoding('utf8')
    socket.on('connect', () => {
      socket.write(JSON.stringify({ id: 1, cmd, params }) + '\n')
    })
    socket.on('data', (chunk) => {
      buffer += chunk
      const newline = buffer.indexOf('\n')
      if (newline === -1) return
      clearTimeout(timer)
      const line = buffer.slice(0, newline).trim()
      try {
        const parsed = JSON.parse(line)
        finish(parsed.ok === false
          ? { ok: false, result: parsed.result, error: String(parsed.error || 'command failed') }
          : { ok: true, result: parsed.result })
      } catch {
        finish({ ok: false, error: `unreadable response: ${line.slice(0, 200)}` })
      }
    })
    socket.on('error', (error) => {
      clearTimeout(timer)
      const code = error && error.code
      finish({
        ok: false,
        unreachable: code === 'ECONNREFUSED' || code === 'ECONNRESET',
        error: code ? `bridge unreachable (${code})` : String((error && error.message) || error),
      })
    })
    socket.on('close', () => {
      clearTimeout(timer)
      finish({ ok: false, unreachable: true, error: 'connection closed before a response' })
    })
  })
}

/**
 * The value a bridge command produced. The bridge wraps it once as
 * `{ ok, result }`, and `request` already unwraps that envelope, so a second
 * `result.result` would drop every dictionary and scalar.
 * @param {{ ok?: boolean, result?: unknown } | undefined} response
 * @returns {unknown} the command's value, or null when it carried none.
 */
export function evalResult(response) {
  if (!response || response.result === undefined) return null
  return response.result
}

/**
 * Wait until a bridge answers, or the deadline passes.
 * @param {number} port
 * @param {number} timeoutMs
 * @param {AbortSignal} [signal]
 * @returns {Promise<boolean>}
 */
export async function waitUntilReady(port, timeoutMs, signal) {
  const deadline = Date.now() + Math.max(1, timeoutMs)
  while (Date.now() < deadline) {
    if (signal && signal.aborted) return false
    const probe = await request(port, 'ping', {}, 1200)
    if (probe.ok) return true
    if (!probe.unreachable) return false
    await new Promise((done) => setTimeout(done, 250))
  }
  return false
}

/**
 * Make the bridge present and registered, without clobbering a file we do not own.
 * @param {string} project - absolute project directory.
 * @returns {{ status: 'present' | 'installed' | 'upgraded' | 'foreign' | 'error', path: string, autoload: boolean, error?: string }}
 */
export function ensureBridge(project) {
  const target = join(project, BRIDGE_RELATIVE)
  let status = 'present'
  try {
    if (!existsSync(target)) {
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, readFileSync(BRIDGE_SOURCE, 'utf8'), 'utf8')
      status = 'installed'
    } else {
      const current = readFileSync(target, 'utf8')
      const firstLine = current.split('\n', 1)[0].trim()
      if (firstLine !== BRIDGE_MARKER) {
        return { status: 'foreign', path: target, autoload: false }
      }
      const shipped = readFileSync(BRIDGE_SOURCE, 'utf8')
      if (current !== shipped) {
        writeFileSync(target, shipped, 'utf8')
        status = 'upgraded'
      }
    }
  } catch (error) {
    return { status: 'error', path: target, autoload: false, error: String((error && error.message) || error) }
  }
  const autoload = registerAutoload(project)
  return { status, path: target, autoload }
}

/**
 * Add the bridge autoload row to project.godot when absent.
 * @param {string} project
 * @returns {boolean} whether the row is present afterwards.
 */
export function registerAutoload(project) {
  const file = join(project, 'project.godot')
  const row = `${BRIDGE_AUTOLOAD}="*res://${BRIDGE_RELATIVE}"`
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return false
  }
  if (new RegExp(`^${BRIDGE_AUTOLOAD}\\s*=`, 'm').test(text)) return true
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  const section = lines.findIndex((line) => line.trim() === '[autoload]')
  if (section === -1) {
    lines.push('', '[autoload]', '', row)
  } else {
    let insertAt = lines.length
    for (let i = section + 1; i < lines.length; i++) {
      if (/^\s*\[/.test(lines[i])) {
        insertAt = i
        break
      }
    }
    while (insertAt > section + 1 && lines[insertAt - 1].trim() === '') insertAt--
    lines.splice(insertAt, 0, row)
  }
  try {
    writeFileSync(file, lines.join('\n'), 'utf8')
    return true
  } catch {
    return false
  }
}
