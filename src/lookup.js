/**
 * Engine lookup: probe candidate executables, then apply the precedence chain
 *   tool argument > project godot-devkit.json > environment > machine inventory
 *   (profile `engines`, legacy `godotPath`, `godot` on PATH).
 *
 * Probing is the only I/O here; it is cached per executable until the file's
 * mtime/size changes, so resolving on every tool call stays cheap.
 */
import { existsSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import { runBounded } from './engine.js'
import {
  engineProblems,
  majorMinor,
  normalizeEnginePath,
  parseEngineVersion,
  pickEngine,
  projectKey,
  readProjectConfig,
  readProjectExpectation,
} from './resolve.js'

/** @type {Map<string, {stamp: string, result: object}>} */
const probes = new Map()

function fileStamp(path) {
  try {
    const stats = statSync(path)
    return `${stats.mtimeMs}:${stats.size}`
  } catch {
    return ''
  }
}

/**
 * Run `<engine> --version` and parse it. Cached until the executable changes.
 * @param {any} subprocess
 * @param {string} path
 * @param {{timeoutMs?: number}} [options]
 * @returns {Promise<{info?: object, error?: string}>}
 */
export async function probeEngine(subprocess, path, { timeoutMs = 8000 } = {}) {
  const target = normalizeEnginePath(path)
  if (!target) return { error: 'no executable path' }
  if (!existsSync(target)) return { error: `executable not found: ${target}` }
  const stamp = fileStamp(target)
  const cached = probes.get(target)
  if (cached && stamp && cached.stamp === stamp) return cached.result
  const outcome = await runBounded({
    subprocess,
    argv: [target, '--version'],
    cwd: dirname(target),
    timeoutMs,
  })
  const info = parseEngineVersion(`${outcome.stdout || ''}\n${outcome.stderr || ''}`)
  const result = info
    ? { info }
    : { error: `cannot read a version string from ${target}${outcome.spawn_error ? ` (${outcome.spawn_error})` : ''}` }
  if (stamp) probes.set(target, { stamp, result })
  return result
}

/**
 * Resolve the engine for one project.
 * @param {object} spec
 * @param {any} spec.subprocess
 * @param {object} [spec.config] - validated plugin config.
 * @param {string} spec.project - absolute project directory.
 * @param {string} [spec.argEngine] - tool argument: alias or absolute path.
 * @param {Record<string, string|undefined>} [spec.env]
 * @returns {Promise<{engine?: object, expectation: object, warnings: string[], error?: string, candidates?: object[]}>}
 */
export async function resolveEngine({ subprocess, config = {}, project, argEngine = '', env = process.env }) {
  const expectation = readProjectExpectation(project)
  const projectFile = readProjectConfig(project)
  const warnings = []
  if (!projectFile.ok) warnings.push(projectFile.error)

  const pinned = projectFile.config.engine || {}
  const expected = {
    version: majorMinor(pinned.version) || majorMinor(expectation.version),
    mono: typeof pinned.mono === 'boolean' ? pinned.mono : expectation.mono,
    signals: expectation.signals,
  }

  const engines = (Array.isArray(config.engines) ? config.engines : []).filter(
    (entry) => entry && typeof entry === 'object' && typeof entry.path === 'string' && entry.path.trim(),
  )

  const fromArgument = String(argEngine || '').trim()
  const fromProject = String(pinned.path || pinned.name || '').trim()
  const fromEnvironment = String((env && env.GODOT_DEVKIT_ENGINE) || '').trim()
  const explicit = fromArgument || fromProject || fromEnvironment
  const source = fromArgument ? 'argument' : fromProject ? 'project' : 'environment'

  if (explicit) {
    const candidate = await explicitCandidate({ explicit, engines, subprocess, source })
    if (candidate.error) return { error: candidate.error, expectation: expected, warnings }
    const problems = engineProblems(candidate.info, expected)
    if (problems.length > 0) {
      warnings.push(`${candidate.info.version}${candidate.info.mono ? ' mono' : ''} does not match the project: ${problems.join('; ')}`)
    }
    return { engine: candidate, expectation: expected, warnings }
  }

  const candidates = []
  const seen = new Set()
  const add = async (path, name, candidateSource, declared = {}) => {
    const cleaned = normalizeEnginePath(path)
    if (!cleaned) return
    const key = projectKey(cleaned)
    if (seen.has(key)) return
    seen.add(key)
    const probe = await probeEngine(subprocess, cleaned)
    let info = probe.info
    let error = probe.error
    if (!info && typeof declared.version === 'string' && declared.version.trim()) {
      const parsed = parseEngineVersion(declared.version.trim())
      if (parsed) {
        info = { ...parsed, mono: typeof declared.mono === 'boolean' ? declared.mono : parsed.mono }
        error = undefined
      }
    }
    candidates.push({ name: name || '', path: cleaned, source: candidateSource, info, error })
  }
  for (const entry of engines) await add(entry.path.trim(), entry.name || '', 'config', entry)
  // The configured inventory is authoritative. Legacy `godotPath` and `godot`
  // on PATH are fallbacks for a profile that has no inventory yet; mixing them
  // in would turn one installed build into several equivalent candidates.
  if (engines.length === 0) {
    if (typeof config.godotPath === 'string' && config.godotPath.trim()) {
      await add(config.godotPath.trim(), '', 'legacy-config')
    }
    let onPath = ''
    try {
      onPath = await subprocess.resolveExecutable('godot')
    } catch {
      onPath = ''
    }
    if (onPath) await add(onPath, '', 'path')
  }

  if (candidates.length === 0) {
    return {
      error:
        'No Godot executable found. Add one in Plugins → godot-devkit-dsh → Configure (or with godot_engine), put godot on PATH, or pin one in godot-devkit.json.',
      expectation: expected,
      warnings,
    }
  }

  const picked = pickEngine({ candidates, expectation: expected, defaultEngine: String(config.defaultEngine || '').trim() })
  if (picked.error) {
    return {
      error: `${picked.error}. ${formatCandidates(picked.candidates || candidates)}${hintFor(expected)}`,
      expectation: expected,
      warnings,
      candidates,
    }
  }
  return { engine: picked.engine, expectation: expected, warnings, candidates }
}

async function explicitCandidate({ explicit, engines, subprocess, source }) {
  const entry = engines.find((candidate) => candidate.name === explicit)
  const path = normalizeEnginePath(entry ? entry.path : explicit)
  if (!entry && !existsSync(path) && !/[\\/]/.test(explicit) && !/\.exe$/i.test(explicit)) {
    const names = engines.map((candidate) => candidate.name).filter(Boolean)
    return { error: `unknown engine "${explicit}"; configured: ${names.length > 0 ? names.join(', ') : 'none'}` }
  }
  const probe = await probeEngine(subprocess, path)
  if (probe.error) return { error: `engine "${explicit}" is unusable: ${probe.error}` }
  return { name: entry ? entry.name : '', path, source, info: probe.info }
}

function formatCandidates(candidates) {
  const rows = candidates.map((candidate) => {
    const label = candidate.info
      ? `${candidate.info.version}${candidate.info.mono ? ' mono' : ''}${candidate.info.channel && candidate.info.channel !== 'stable' ? ` ${candidate.info.channel}` : ''}`
      : 'unusable'
    const name = candidate.name ? `${candidate.name}=` : ''
    const problems = Array.isArray(candidate.problems) && candidate.problems.length > 0
      ? ` — ${candidate.problems.join('; ')}`
      : candidate.error
        ? ` — ${candidate.error}`
        : ''
    return `${name}${label}${problems} [${candidate.source}] ${candidate.path}`
  })
  return rows.length > 0 ? `Candidates: ${rows.join('; ')}.` : ''
}

function hintFor(expectation) {
  if (!expectation.version && expectation.mono !== true) return ''
  return ' Pin one with godot-devkit.json (engine.name) or set defaultEngine to one of the candidates.'
}
