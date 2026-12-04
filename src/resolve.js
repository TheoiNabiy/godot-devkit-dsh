/**
 * Per-project engine resolution, pure part: what a project says it needs, how
 * an engine version string is read, and whether a candidate fits.
 *
 * The profile owns the machine inventory (which engines are installed); the
 * project owns its requirement (`config/features`, C# markers, and an optional
 * `godot-devkit.json`). Nothing here touches the engine: probing lives in
 * lookup.js and process execution in engine.js.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

/** Project-local binding file this plugin reads but never writes. */
export const PROJECT_CONFIG_FILE = 'godot-devkit.json'

/**
 * Stable identity for a project directory. Case-insensitive on Windows/macOS,
 * separator-insensitive everywhere.
 * @param {string} project
 * @returns {string}
 */
export function projectKey(project) {
  const normalized = String(project || '').replace(/\\/g, '/').replace(/\/+$/, '')
  return process.platform === 'win32' || process.platform === 'darwin' ? normalized.toLowerCase() : normalized
}

/**
 * Clean a path a user pasted or stored. Explorer's "Copy as path" wraps the
 * location in quotes, so matched ASCII or curly quotes and surrounding
 * whitespace are removed before the path is probed or saved.
 * @param {string} value
 * @returns {string}
 */
export function normalizeEnginePath(value) {
  let text = String(value === null || value === undefined ? '' : value).trim()
  const pairs = [
    ['"', '"'],
    ["'", "'"],
    ['“', '”'],
    ['‘', '’'],
  ]
  let changed = true
  while (changed && text.length >= 2) {
    changed = false
    for (const [open, close] of pairs) {
      if (text.startsWith(open) && text.endsWith(close)) {
        text = text.slice(open.length, text.length - close.length).trim()
        changed = true
      }
    }
  }
  return text
}

/**
 * Read a Godot version string such as `4.7.2.stable.mono.official.ed1daf0bf`
 * or `4.8.rc2.official.5ba7e0ac4`.
 * @param {string} output
 * @returns {{raw: string, major: number, minor: number, patch: number|null, majorMinor: string, version: string, channel: string, mono: boolean}|null}
 */
export function parseEngineVersion(output) {
  const line = String(output || '')
    .split(/\r?\n/)
    .map((value) => value.trim())
    .find((value) => /^\d+\.\d+/.test(value))
  if (!line) return null
  const token = line.split(/\s+/)[0]
  const numbers = []
  let channel = ''
  let mono = false
  for (const part of token.split('.').filter(Boolean)) {
    if (/^\d+$/.test(part)) {
      if (!channel) numbers.push(Number(part))
    } else if (part.toLowerCase() === 'mono') {
      mono = true
    } else if (!channel) {
      channel = part
    }
  }
  if (numbers.length < 2) return null
  return {
    raw: token,
    major: numbers[0],
    minor: numbers[1],
    patch: numbers.length > 2 ? numbers[2] : null,
    majorMinor: `${numbers[0]}.${numbers[1]}`,
    version: numbers.join('.'),
    channel,
    mono,
  }
}

/**
 * `4.7.2` and `4.7` both become `4.7`; anything without two numbers becomes ''.
 * @param {string} value
 * @returns {string}
 */
export function majorMinor(value) {
  const match = String(value || '').match(/(\d+)\.(\d+)/)
  return match ? `${match[1]}.${match[2]}` : ''
}

/**
 * What the project itself reveals about the engine it needs, with no engine
 * process involved.
 * @param {string} project - absolute project directory.
 * @returns {{version: string, mono: boolean, name: string, features: string[], signals: string[], file: string}}
 */
export function readProjectExpectation(project) {
  const expectation = {
    version: '',
    mono: false,
    name: '',
    features: [],
    signals: [],
    file: join(project, 'project.godot'),
  }
  let text = ''
  try {
    text = readFileSync(expectation.file, 'utf8')
  } catch {
    return expectation
  }
  const features = text.match(/^config\/features=PackedStringArray\((.*)\)$/m)
  if (features) {
    for (const quoted of features[1].matchAll(/"([^"]*)"/g)) {
      const value = quoted[1]
      expectation.features.push(value)
      if (!expectation.version && /^\d+\.\d+/.test(value)) expectation.version = majorMinor(value)
      if (value === 'C#') expectation.mono = true
    }
    if (expectation.mono) expectation.signals.push('config/features C#')
  }
  if (/^\[dotnet\]$/m.test(text) || /^dotnet\/project\/assembly_name=/m.test(text)) {
    expectation.mono = true
    expectation.signals.push('project.godot [dotnet]')
  }
  const name = text.match(/^config\/name="([^"]*)"/m)
  if (name) expectation.name = name[1]
  try {
    if (readdirSync(project).some((entry) => /\.(?:csproj|sln)$/i.test(entry))) {
      expectation.mono = true
      expectation.signals.push('C# project file')
    }
  } catch {
    // an unreadable directory only lowers confidence
  }
  return expectation
}

/**
 * Read the optional project binding file.
 * @param {string} project
 * @returns {{ok: boolean, present: boolean, file: string, config: {engine: {name: string, path: string, version: string, mono: boolean|undefined}, port: number|undefined}, error?: string}}
 */
export function readProjectConfig(project) {
  const file = join(project, PROJECT_CONFIG_FILE)
  if (!existsSync(file)) {
    return { ok: true, present: false, file, config: { engine: { name: '', path: '', version: '', mono: undefined }, port: undefined } }
  }
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('expected a JSON object')
    const engine = parsed.engine && typeof parsed.engine === 'object' && !Array.isArray(parsed.engine) ? parsed.engine : {}
    const port = Number.isInteger(parsed.port) && parsed.port > 0 && parsed.port < 65536 ? parsed.port : undefined
    return {
      ok: true,
      present: true,
      file,
      config: {
        engine: {
          name: typeof engine.name === 'string' ? engine.name.trim() : '',
          path: typeof engine.path === 'string' ? engine.path.trim() : '',
          version: typeof engine.version === 'string' ? engine.version.trim() : '',
          mono: typeof engine.mono === 'boolean' ? engine.mono : undefined,
        },
        port,
      },
    }
  } catch (error) {
    return {
      ok: false,
      present: true,
      file,
      config: { engine: { name: '', path: '', version: '', mono: undefined }, port: undefined },
      error: `${PROJECT_CONFIG_FILE} is unusable: ${String((error && error.message) || error)}`,
    }
  }
}

/**
 * Reasons an engine does not satisfy the project, empty when it does.
 * @param {{majorMinor?: string, version?: string, mono?: boolean}} info
 * @param {{version?: string, mono?: boolean}} expectation
 * @returns {string[]}
 */
export function engineProblems(info, expectation = {}) {
  const problems = []
  if (!info) return ['no version information']
  const expected = majorMinor(expectation.version)
  if (expected && info.majorMinor !== expected) {
    problems.push(`engine ${info.majorMinor || info.version}, project expects ${expected}`)
  }
  if (expectation.mono === true && info.mono !== true) {
    problems.push('project uses C#, this engine is not a .NET build')
  }
  return problems
}

/**
 * Pick one candidate out of the probed set. Deterministic: an exact flavor
 * match wins, then the newest patch, then `defaultEngine`, and anything still
 * tied is reported instead of guessed.
 * @param {object} spec
 * @param {Array<{name: string, path: string, source: string, info?: object, error?: string}>} spec.candidates
 * @param {{version?: string, mono?: boolean}} spec.expectation
 * @param {string} [spec.defaultEngine]
 * @returns {{engine?: object, error?: string, candidates?: object[]}}
 */
export function pickEngine({ candidates, expectation = {}, defaultEngine = '' }) {
  const usable = candidates.filter((candidate) => candidate.info)
  if (usable.length === 0) return { error: 'no usable Godot executable', candidates }
  const matches = usable.filter((candidate) => engineProblems(candidate.info, expectation).length === 0)
  if (matches.length === 0) {
    return {
      error: `no engine matches ${describeExpectation(expectation)}`,
      candidates: usable.map((candidate) => ({ ...candidate, problems: engineProblems(candidate.info, expectation) })),
    }
  }
  let pool = matches
  if (expectation.mono !== true) {
    const nonMono = matches.filter((candidate) => candidate.info.mono !== true)
    if (nonMono.length > 0) pool = nonMono
  }
  const ranked = [...pool].sort((a, b) => {
    const patchA = a.info.patch === null || a.info.patch === undefined ? -1 : a.info.patch
    const patchB = b.info.patch === null || b.info.patch === undefined ? -1 : b.info.patch
    return patchB - patchA
  })
  const best = ranked[0]
  const tied = ranked.filter(
    (candidate) => candidate.info.version === best.info.version && candidate.info.mono === best.info.mono,
  )
  if (tied.length === 1) return { engine: best }
  const named = defaultEngine ? tied.find((candidate) => candidate.name === defaultEngine) : undefined
  if (named) return { engine: named }
  return {
    error: `ambiguous engine: ${tied.length} candidates match ${describeExpectation(expectation)}`,
    candidates: tied,
  }
}

/**
 * Human-readable project requirement, e.g. `4.7 C#/.NET`.
 * @param {{version?: string, mono?: boolean}} expectation
 * @returns {string}
 */
export function describeExpectation(expectation = {}) {
  const parts = []
  if (majorMinor(expectation.version)) parts.push(majorMinor(expectation.version))
  if (expectation.mono === true) parts.push('C#/.NET')
  return parts.length > 0 ? parts.join(' ') : 'an unspecified engine'
}

/**
 * Default alias for a probed engine: `4.7.2-mono`, `4.8-standard`.
 * @param {{version?: string, majorMinor?: string, mono?: boolean}} info
 * @returns {string}
 */
export function engineLabel(info = {}) {
  const version = String(info.version || info.majorMinor || 'engine').trim() || 'engine'
  return `${version}-${info.mono ? 'mono' : 'standard'}`
}

/**
 * Make an alias unique within an inventory, appending `-2`, `-3`, ... as needed.
 * @param {string} base
 * @param {Array<{name?: string}>} engines
 * @returns {string}
 */
export function uniqueEngineName(base, engines = []) {
  const clean = String(base || 'engine').trim().replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'engine'
  const names = new Set((engines || []).map((entry) => entry && entry.name).filter(Boolean))
  if (!names.has(clean)) return clean
  let index = 2
  while (names.has(`${clean}-${index}`)) index++
  return `${clean}-${index}`
}

/**
 * Find an inventory row by alias or by executable path.
 * @param {Array<{name?: string, path?: string}>} engines
 * @param {string} needle
 * @returns {object|null}
 */
export function findEngineEntry(engines, needle) {
  const target = String(needle || '').trim()
  if (!target) return null
  const list = engines || []
  return (
    list.find((entry) => entry && entry.name === target) ||
    list.find((entry) => entry && entry.path && projectKey(entry.path) === projectKey(target)) ||
    null
  )
}
