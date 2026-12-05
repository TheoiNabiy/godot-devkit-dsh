/**
 * godot-devkit: the three things an agent actually needs from a game engine —
 * a process channel, static verification, and live observation.
 *
 * Six project tools, no prompt sections, no vocabulary of engine API
 * aliases. Anything beyond these primitives is `godot_eval`.
 *
 * Every tool here needs the engine process. Reading project files and editing
 * plugin configuration are not tools: the agent already has file tools, and
 * setup belongs to the Configure page.
 */
import { mkdirSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import Schema from '@deepseek-ai/schemastery'
import {
  buildDotnetArgs,
  buildImportArgs,
  buildPlayArgs,
  buildRunArgs,
  classCacheState,
  classifyRun,
  resolveProject,
  runBounded,
  summarizeSuite,
  toRes,
} from './src/engine.js'
import { BRIDGE_AUTOLOAD, ensureBridge, evalResult, request } from './src/bridge.js'
import { resolveEngine } from './src/lookup.js'
import {
  describeExpectation,
  normalizeEnginePath,
  projectKey,
  readProjectConfig,
} from './src/resolve.js'
import { instanceFor, instanceIndex, normalizePort, planPort, readNewOutput, samePath, startInstance, stopAll, stopInstance } from './src/instance.js'

export const inject = ['subprocess', 'tools']

export const Config = Schema.object({
  engines: Schema.array(
    Schema.object({
      name: Schema.string().default(''),
      path: Schema.string(),
      version: Schema.string().default(''),
      mono: Schema.boolean().default(false),
    }),
  ).default([]).volatile(),
  port: Schema.number().default(9090),
})

const text = (value) => [{ type: 'text', text: value }]

/** Keep a rendered stream short enough to stay useful in context. */
function tail(textValue, limit = 3500) {
  if (!textValue) return ''
  const value = String(textValue)
  return value.length <= limit ? value : `…(${value.length - limit} earlier characters omitted)\n${value.slice(-limit)}`
}

function formatErrors(errors) {
  if (!Array.isArray(errors) || errors.length === 0) return ''
  return '\n' + errors.map((error) => `  ${error.file}:${error.line}  ${error.message}`).join('\n')
}

/** One line stating which engine a call used, plus any resolution warnings. */
function engineLine(engine) {
  if (!engine) return ''
  const version = [engine.version, engine.mono ? 'mono' : '', engine.channel && engine.channel !== 'stable' ? engine.channel : '']
    .filter(Boolean)
    .join(' ')
  const notes = Array.isArray(engine.warnings) && engine.warnings.length > 0
    ? `\n${engine.warnings.map((warning) => `note: ${warning}`).join('\n')}`
    : ''
  return `engine: ${version} (${engine.source})${notes}`
}

/** One line for the class-cache prelude, or '' when it was not needed. */
function cacheLine(cache) {
  if (!cache || !cache.needed) return ''
  if (cache.refreshed) return `cache refreshed in ${cache.duration_ms} ms (${cache.reason})`
  const detail = cache.stderr ? String(cache.stderr).trim().split('\n').pop() : ''
  return `cache refresh FAILED (exit ${cache.exit_code === undefined ? '?' : cache.exit_code})` +
    (detail ? `: ${detail}` : '') +
    ` — ${cache.reason}`
}

export function apply(ctx, config) {
  const pluginConfig = config && typeof config === 'object' ? config : {}
  const basePort = normalizePort(pluginConfig.port)

  function sessionDirectory(exec) {
    try {
      const session = exec && exec.agent ? exec.agent.session : undefined
      if (session && ctx.workingDirectory) return ctx.workingDirectory.get(session)
    } catch {
      // Fall through to the process directory.
    }
    return process.cwd()
  }

  function projectOf(input, exec) {
    return resolveProject(input, sessionDirectory(exec))
  }

  /** The engine inventory, plain even though the config field is volatile (UI-editable). */
  function readEngines() {
    const raw = pluginConfig.engines
    const list = raw && typeof raw.get === 'function' ? raw.get() : raw
    const seen = new Set()
    const engines = []
    for (const entry of Array.isArray(list) ? list : []) {
      if (!entry) continue
      const path = normalizeEnginePath(entry.path)
      if (!path) continue
      const key = projectKey(path)
      if (seen.has(key)) continue
      seen.add(key)
      const declared = {}
      if (typeof entry.version === 'string' && entry.version.trim()) declared.version = entry.version.trim()
      if (typeof entry.mono === 'boolean' && entry.mono) declared.mono = true
      engines.push({ name: String(entry.name || '').trim(), path, ...declared })
    }
    return engines
  }

  /** Resolve the engine this project needs; the result always names its source. */
  async function engineFor(project, argEngine) {
    return resolveEngine({
      subprocess: ctx.subprocess,
      config: { engines: readEngines() },
      project,
      argEngine,
    })
  }

  function engineBlock(resolved) {
    if (!resolved || !resolved.engine) return undefined
    return {
      path: resolved.engine.path,
      name: resolved.engine.name || '',
      version: resolved.engine.info.version,
      mono: resolved.engine.info.mono,
      channel: resolved.engine.info.channel || '',
      source: resolved.engine.source,
      expected: describeExpectation(resolved.expectation),
      warnings: resolved.warnings || [],
    }
  }

  function describeInstances() {
    const entries = instanceIndex()
    if (entries.length === 0) return 'No instance is running in this session.'
    return `Running instances: ${entries.map((entry) => `${entry.project} (port ${entry.port})`).join(', ')}.`
  }

  /**
   * Address the live instance for a project. Without a project, a single
   * instance is used; with several, the caller has to name one.
   */
  async function liveTarget(args, exec) {
    const explicit = typeof args.project_path === 'string' ? args.project_path.trim() : ''
    let project = ''
    if (explicit) {
      const resolved = projectOf(explicit, exec)
      if (!resolved.ok) return { ok: false, error: resolved.error }
      project = resolved.project
    } else {
      const resolved = projectOf(undefined, exec)
      if (resolved.ok) project = resolved.project
    }

    if (project) {
      const key = projectKey(project)
      const entry = instanceFor(key)
      if (entry) return { ok: true, project, key, port: entry.port }
      const projectFile = readProjectConfig(project)
      const pinned = projectFile.ok ? projectFile.config.port : undefined
      const plan = await planPort({ project, key, pinned, base: basePort })
      if (plan.ok && plan.external) return { ok: true, project, key, port: plan.port, adopted: true }
      const legacy = await request(basePort, 'ping', {}, 1000)
      if (legacy.ok) {
        const holder = legacy.result && typeof legacy.result.project === 'string' ? legacy.result.project : ''
        if (holder && samePath(holder, project)) return { ok: true, project, key, port: basePort, adopted: true }
      }
      return { ok: false, error: `no live instance for ${project}. ${describeInstances()}` }
    }

    const entries = instanceIndex()
    if (entries.length === 1) {
      return { ok: true, project: entries[0].project, key: projectKey(entries[0].project), port: entries[0].port }
    }
    if (entries.length > 1) {
      return {
        ok: false,
        error: `several live instances; pass project_path to pick one: ${entries.map((entry) => `${entry.project} (port ${entry.port})`).join(', ')}`,
      }
    }
    const legacy = await request(basePort, 'ping', {}, 1500)
    if (legacy.ok) {
      const holder = legacy.result && typeof legacy.result.project === 'string' ? legacy.result.project : ''
      return { ok: true, project: holder, key: holder ? projectKey(holder) : '', port: basePort, adopted: true }
    }
    return { ok: false, error: 'no live instance. Start one with godot_run { background: true }, or pass project_path.' }
  }

  async function bridgeCall(port, cmd, params, timeoutMs) {
    const response = await request(port, cmd, params, timeoutMs)
    if (!response.ok && response.unreachable) {
      return {
        ok: false,
        error: `nothing is answering on 127.0.0.1:${port}. Start an instance with godot_run (background: true) first.`,
      }
    }
    return response
  }

  /** Wait, honouring cancellation. */
  function sleep(ms, signal) {
    return new Promise((resolve) => {
      if (ms <= 0) return resolve()
      const timer = setTimeout(done, ms)
      function done() {
        clearTimeout(timer)
        if (signal) signal.removeEventListener('abort', done)
        resolve()
      }
      if (signal) signal.addEventListener('abort', done, { once: true })
    })
  }

  /**
   * Refresh the global class cache when a headless run would otherwise start
   * with a stale one — the state that makes `class_name` identifiers unresolved.
   */
  async function refreshClassCache({ engine, project, refresh, exec, timeoutMs }) {
    if (refresh === 'never') return { needed: false, reason: 'skipped' }
    const state = classCacheState(project)
    if (!state.needed && refresh !== 'always') return { needed: false, reason: state.reason }
    const started = Date.now()
    const outcome = await runBounded({
      subprocess: ctx.subprocess,
      argv: [engine, ...buildImportArgs(project)],
      cwd: project,
      timeoutMs: timeoutMs || 180000,
      signal: exec.signal,
    })
    return {
      needed: true,
      reason: state.reason,
      refreshed: outcome.ok,
      duration_ms: Date.now() - started,
      ...(outcome.ok ? {} : { exit_code: outcome.exit_code, stderr: tail(outcome.stderr, 800) }),
    }
  }

  const tools = [
    defineTool({
      name: 'godot_run',
      description:
        'Run a Godot project to completion and report what happened: exit code, output tails, and file:line diagnostics. Use it for a test scene or a script that quits; add frames when the scene never exits on its own. With background, start the game and keep it running for godot_eval, godot_shot and godot_tree; with stop, end the instance for this project. The engine is resolved per project (godot-devkit.json, then the engines added on the Configure page); engine overrides it for one call. An instance started elsewhere is adopted, never terminated.',
      parameters: {
        project_path: {
          type: 'string',
          description: 'Project directory, or any path inside it. Defaults to the session working directory.',
        },
        engine: {
          type: 'string',
          description:
            'Engine alias from the Configure page, or an absolute executable path. Defaults to the project requirement.',
        },
        script: {
          type: 'string',
          description: 'Project-relative GDScript to run instead of the main scene, e.g. tools/check.gd. It owns its exit code.',
        },
        scene: { type: 'string', description: 'Project-relative scene to run instead of the main scene.' },
        args: {
          type: 'array',
          items: { type: 'string' },
          description: 'Arguments forwarded after --, readable from OS.get_cmdline_user_args().',
        },
        frames: { type: 'integer', description: 'Quit after this many frames, for a run that never exits on its own.' },
        timeout_ms: { type: 'integer', description: 'Terminate the run after this many milliseconds. Default 120000.' },
        wait_ms: {
          type: 'integer',
          description: 'For a background start, how long to wait for the bridge before giving up. Default 25000; clamped to 1000..300000.',
        },
        background: { type: 'boolean', description: 'Start the game and leave it running; returns the bridge port.' },
        stop: { type: 'boolean', description: 'Stop the instance this session started for the resolved project.' },
        refresh: {
          type: 'string',
          enum: ['auto', 'always', 'never'],
          description:
            'Class-cache prelude before the run. auto refreshes when the cache is missing or older than the newest script, which is what makes class_name identifiers resolve; always forces the import pass; never skips it. Default auto.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            ok: { type: 'boolean', required: true },
            exit_code: { type: 'number' },
            timed_out: { type: 'boolean' },
            cancelled: { type: 'boolean' },
            duration_ms: { type: 'number' },
            stdout: { type: 'string' },
            stderr: { type: 'string' },
            errors: { type: 'json' },
            diagnosis: { type: 'string' },
            cache: { type: 'json' },
            port: { type: 'number' },
            external: { type: 'boolean' },
            stopped: { type: 'boolean' },
            reused: { type: 'boolean' },
            project: { type: 'string' },
            engine: { type: 'json' },
          },
        },
        render(_args, value) {
          if (value.stopped) {
            return text(['instance stopped', value.project ? `project: ${value.project}` : ''].filter(Boolean).join('\n'))
          }
          if (value.port !== undefined && value.exit_code === undefined) {
            return text(
              [
                `background instance on port ${value.port}${value.external ? ' (adopted: started outside this session)' : ''}`,
                value.project ? `project: ${value.project}` : '',
                engineLine(value.engine),
              ]
                .filter(Boolean)
                .join('\n'),
            )
          }
          if (value.error) {
            return text(
              [`error: ${value.error}`, value.project ? `project: ${value.project}` : '', engineLine(value.engine)]
                .filter(Boolean)
                .join('\n'),
            )
          }
          const header = value.cancelled
            ? `cancelled after ${value.duration_ms} ms`
            : value.timed_out
              ? `timed out after ${value.duration_ms} ms`
              : `exit ${value.exit_code} in ${value.duration_ms} ms`
          return text(
            [
              header,
              value.project ? `project: ${value.project}` : '',
              engineLine(value.engine),
              value.diagnosis && value.diagnosis !== 'ok' ? `diagnosis: ${value.diagnosis} — ${value.next || ''}` : '',
              cacheLine(value.cache),
              value.errors && value.errors.length ? `diagnostics:` + formatErrors(value.errors) : '',
              value.stdout ? `stdout:\n${tail(value.stdout)}` : '',
              value.stderr ? `stderr:\n${tail(value.stderr)}` : '',
            ]
              .filter(Boolean)
              .join('\n'),
          )
        },
      },
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        if (args.stop) {
          const project = projectOf(args.project_path, exec)
          if (project.ok) {
            const stopped = await stopInstance(projectKey(project.project))
            return stopped.ok
              ? { ok: true, stopped: true, project: project.project }
              : { ok: false, error: stopped.error, project: project.project }
          }
          const entries = instanceIndex()
          if (entries.length === 1) {
            const stopped = await stopInstance(projectKey(entries[0].project))
            return stopped.ok
              ? { ok: true, stopped: true, project: entries[0].project }
              : { ok: false, error: stopped.error, project: entries[0].project }
          }
          return { ok: false, error: project.error }
        }
        const project = projectOf(args.project_path, exec)
        if (!project.ok) return { ok: false, error: project.error }

        const resolved = await engineFor(project.project, args.engine)
        if (resolved.error) {
          const notes = (resolved.warnings || []).map((warning) => `note: ${warning}`).join('\n')
          return { ok: false, error: notes ? `${resolved.error}\n${notes}` : resolved.error, project: project.project }
        }
        const engine = engineBlock(resolved)
        const refresh = typeof args.refresh === 'string' ? args.refresh : 'auto'
        const cache = await refreshClassCache({
          engine: resolved.engine.path,
          project: project.project,
          refresh,
          exec,
          timeoutMs: Number.isInteger(args.timeout_ms) ? args.timeout_ms : 120000,
        })

        if (args.background) {
          const key = projectKey(project.project)
          const running = instanceFor(key)
          if (running && (!running.engine || samePath(running.engine, resolved.engine.path))) {
            return { ok: true, port: running.port, project: project.project, engine, cache, reused: true }
          }
          if (running) {
            if (!running.owned) {
              return {
                ok: false,
                error: `this project already has an instance started outside this session on ${running.engine || 'another engine'}; stop it before switching engines`,
                project: project.project,
                engine,
                cache,
              }
            }
            const stopped = await stopInstance(key)
            if (!stopped.ok) return { ok: false, error: stopped.error, project: project.project, engine, cache }
          }
          const bridge = ensureBridge(project.project)
          if (bridge.status === 'foreign') {
            return {
              ok: false,
              error: `${bridge.path} exists but was not written by godot-devkit. Move it aside, or use a project without a conflicting bridge.`,
              cache,
              project: project.project,
              engine,
            }
          }
          if (bridge.status === 'error') {
            return { ok: false, error: bridge.error, cache, project: project.project, engine }
          }
          if (!bridge.autoload) {
            return {
              ok: false,
              error: `cannot register the ${BRIDGE_AUTOLOAD} autoload in project.godot; make the file writable and retry`,
              cache,
              project: project.project,
              engine,
            }
          }
          const projectFile = readProjectConfig(project.project)
          const pinned = projectFile.ok ? projectFile.config.port : undefined
          const playArgs = buildPlayArgs({ project: project.project, scene: args.scene, args: args.args })
          const exclude = new Set()
          let lastFailure = null
          for (let attempt = 0; attempt < 3; attempt++) {
            const plan = await planPort({ project: project.project, key, pinned, base: basePort, exclude })
            if (!plan.ok) {
              return { ok: false, error: plan.error, project: project.project, engine, cache }
            }
            const started = await startInstance({
              subprocess: ctx.subprocess,
              godot: resolved.engine.path,
              project: project.project,
              key,
              port: plan.port,
              args: playArgs,
              waitMs: Number.isInteger(args.wait_ms) ? Math.max(1000, Math.min(args.wait_ms, 300000)) : 25000,
              signal: exec.signal,
            })
            if (started.ok) return { ...started, cache, project: project.project, engine }
            lastFailure = started
            if (pinned || !/did not answer/.test(String(started.error || ''))) {
              return { ...started, cache, project: project.project, engine }
            }
            exclude.add(plan.port)
          }
          return {
            ...(lastFailure || { ok: false, error: 'could not start the bridge on a free port' }),
            project: project.project,
            engine,
            cache,
          }
        }

        const outcome = await runBounded({
          subprocess: ctx.subprocess,
          argv: [resolved.engine.path, ...buildRunArgs({
            project: project.project,
            script: args.script,
            scene: args.scene,
            frames: args.frames,
            args: args.args,
          })],
          cwd: project.project,
          timeoutMs: Number.isInteger(args.timeout_ms) ? args.timeout_ms : 120000,
          signal: exec.signal,
        })
        const diagnosis = classifyRun(outcome)
        return { ...outcome, diagnosis: diagnosis.kind, next: diagnosis.hint, cache, project: project.project, engine }
      },
    }),

    defineTool({
      name: 'godot_check',
      description:
        'Static verification without running the game: parse-check one GDScript file, build the C# project, or run the import pass. A parse check refreshes a stale class cache first, so class_name identifiers resolve. Returns file:line diagnostics and a boolean ok.',
      parameters: {
        project_path: {
          type: 'string',
          description: 'Project directory, or any path inside it. Defaults to the session working directory.',
        },
        engine: {
          type: 'string',
          description:
            'Engine alias from the Configure page, or an absolute executable path. Defaults to the project requirement.',
        },
        path: {
          type: 'string',
          description: 'Project-relative .gd file to parse-check. Omit it to verify the whole project.',
        },
        timeout_ms: { type: 'integer', description: 'Terminate the check after this many milliseconds. Default 180000.' },
        refresh: {
          type: 'string',
          enum: ['auto', 'always', 'never'],
          description:
            'Class-cache prelude before a parse check or script suite. auto refreshes when the cache is missing or older than the newest script, so class_name identifiers resolve; always forces the import pass; never skips it. Default auto.',
        },
        scripts: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Project-relative check scripts to run in order and summarize, e.g. a list of SceneTree scripts that call quit(0) or quit(1). Each owns its exit code.',
        },
        stop_on_fail: { type: 'boolean', description: 'Stop the suite at the first failing script. Default false.' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            ok: { type: 'boolean', required: true },
            mode: { type: 'string' },
            exit_code: { type: 'number' },
            cancelled: { type: 'boolean' },
            errors: { type: 'json' },
            output: { type: 'string' },
            total: { type: 'number' },
            passed: { type: 'number' },
            failed: { type: 'number' },
            results: { type: 'json' },
            cache: { type: 'json' },
            project: { type: 'string' },
            engine: { type: 'json' },
          },
        },
        render(_args, value) {
          if (value.mode === 'suite') {
            const rows = Array.isArray(value.results)
              ? value.results.map((row) =>
                  `  ${row.ok ? 'PASS' : 'FAIL'}  ${String(row.duration_ms).padStart(6)} ms  ${row.script}` +
                  (row.ok ? '' : `  (${row.diagnosis}${row.errors && row.errors.length ? `, ${row.errors[0].file}:${row.errors[0].line}` : ''})`),
                )
              : []
            return text(
              [
                `suite: ${value.passed}/${value.total} passed` + (value.failed ? `, first failure: ${value.results.find((row) => !row.ok).script}` : ''),
                engineLine(value.engine),
                cacheLine(value.cache),
              ]
                .concat(rows)
                .filter(Boolean)
                .join('\n'),
            )
          }
          if (value.error) {
            return text([`error: ${value.error}`, value.project ? `project: ${value.project}` : '', engineLine(value.engine)].filter(Boolean).join('\n'))
          }
          const header = value.cancelled
            ? `${value.mode}: cancelled`
            : `${value.mode}: ${value.ok ? 'ok' : 'failed'} (exit ${value.exit_code})`
          return text(
            [
              header,
              engineLine(value.engine),
              cacheLine(value.cache),
              value.errors && value.errors.length ? formatErrors(value.errors).trim() : '',
              value.output ? tail(value.output) : '',
            ]
              .filter(Boolean)
              .join('\n'),
          )
        },
      },
      timeoutMs: 240000,
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        const project = projectOf(args.project_path, exec)
        if (!project.ok) return { ok: false, error: project.error }
        const timeoutMs = Number.isInteger(args.timeout_ms) ? args.timeout_ms : 180000
        const refresh = typeof args.refresh === 'string' ? args.refresh : 'auto'
        const target = typeof args.path === 'string' ? args.path.trim() : ''
        let resolved = null
        const requireEngine = async () => {
          if (!resolved) resolved = await engineFor(project.project, args.engine)
          return resolved
        }

        if (Array.isArray(args.scripts) && args.scripts.length > 0) {
          const selection = await requireEngine()
          if (selection.error) return { ok: false, error: selection.error, project: project.project }
          const cache = await refreshClassCache({
            engine: selection.engine.path,
            project: project.project,
            refresh,
            exec,
            timeoutMs,
          })
          const list = args.scripts.slice(0, 50)
          const results = []
          for (const script of list) {
            if (exec.signal && exec.signal.aborted) break
            const outcome = await runBounded({
              subprocess: ctx.subprocess,
              argv: [selection.engine.path, '--headless', '--path', project.project, '--script', toRes(script)],
              cwd: project.project,
              timeoutMs,
              signal: exec.signal,
            })
            const diagnosis = classifyRun(outcome)
            results.push({
              script,
              ok: outcome.ok,
              exit_code: outcome.exit_code,
              duration_ms: outcome.duration_ms,
              diagnosis: diagnosis.kind,
              errors: outcome.errors,
            })
            if (!outcome.ok && args.stop_on_fail) break
          }
          const summary = summarizeSuite(results)
          return { ...summary, mode: 'suite', results, cache, project: project.project, engine: engineBlock(selection) }
        }

        if (target && /\.gd$/i.test(target)) {
          const selection = await requireEngine()
          if (selection.error) return { ok: false, error: selection.error, project: project.project }
          const cache = await refreshClassCache({
            engine: selection.engine.path,
            project: project.project,
            refresh,
            exec,
            timeoutMs,
          })
          const outcome = await runBounded({
            subprocess: ctx.subprocess,
            argv: [selection.engine.path, '--headless', '--path', project.project, '--check-only', '--script', toRes(target)],
            cwd: project.project,
            timeoutMs,
            signal: exec.signal,
          })
          return {
            ...outcome,
            mode: 'gdscript',
            ok: outcome.ok && outcome.errors.length === 0,
            output: tail(`${outcome.stdout}\n${outcome.stderr}`, 5000),
            cache,
            project: project.project,
            engine: engineBlock(selection),
          }
        }

        const csproj = findCsproj(project.project)
        if (csproj) {
          let dotnet
          try {
            dotnet = await ctx.subprocess.resolveExecutable('dotnet')
          } catch {
            return { ok: false, error: 'this project has a .csproj but no dotnet executable is on PATH', project: project.project }
          }
          const outcome = await runBounded({
            subprocess: ctx.subprocess,
            argv: [dotnet, ...buildDotnetArgs(csproj)],
            cwd: project.project,
            timeoutMs,
            signal: exec.signal,
          })
          return {
            ...outcome,
            mode: 'csharp',
            errors: outcome.errors,
            output: tail(`${outcome.stdout}\n${outcome.stderr}`, 5000),
            ok: outcome.exit_code === 0 && !outcome.spawn_error,
            project: project.project,
          }
        }

        const selection = await requireEngine()
        if (selection.error) return { ok: false, error: selection.error, project: project.project }
        const outcome = await runBounded({
          subprocess: ctx.subprocess,
          argv: [selection.engine.path, '--headless', '--path', project.project, '--import'],
          cwd: project.project,
          timeoutMs,
          signal: exec.signal,
        })
        return {
          ...outcome,
          mode: 'import',
          ok: outcome.ok && outcome.errors.length === 0,
          output: tail(`${outcome.stdout}\n${outcome.stderr}`, 5000),
          project: project.project,
          engine: engineBlock(selection),
        }
      },
    }),

    defineTool({
      name: 'godot_eval',
      description:
        'Evaluate GDScript inside the running game and return its value as JSON. The snippet runs in a temporary node with access to the scene tree, so it fits inspection and small state changes better than any fixed vocabulary. Requires a running instance for the project (pass project_path when several are running).',
      parameters: {
        project_path: {
          type: 'string',
          description: 'Project whose instance to talk to. Defaults to the session working directory when it is a project.',
        },
        code: {
          type: 'string',
          required: true,
          description: 'GDScript statements; the value of an explicit return is the result. A bare final expression is not captured.',
        },
        timeout_ms: { type: 'integer', description: 'Give up after this many milliseconds. Default 15000.' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            ok: { type: 'boolean', required: true },
            result: { type: 'json' },
            project: { type: 'string' },
            port: { type: 'number' },
            error: { type: 'string' },
          },
        },
        render(_args, value) {
          if (!value.ok) return text(`error: ${value.error}`)
          return text(JSON.stringify(value.result, null, 2))
        },
      },
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        if (exec.signal && exec.signal.aborted) return { ok: false, error: 'cancelled' }
        const target = await liveTarget(args, exec)
        if (!target.ok) return { ok: false, error: target.error }
        const response = await bridgeCall(target.port, 'eval', { code: args.code }, Number.isInteger(args.timeout_ms) ? args.timeout_ms : 15000)
        if (response.ok) {
          return { ok: true, result: evalResult(response), project: target.project, port: target.port }
        }
        return { ok: false, error: response.error, project: target.project, port: target.port }
      },
    }),

    defineTool({
      name: 'godot_shot',
      description:
        'Capture the running game viewport to a PNG and return its path, width and height. Read the file to look at it; no image data is inlined here. Targets the project instance (pass project_path when several are running).',
      parameters: {
        project_path: {
          type: 'string',
          description: 'Project whose instance to talk to. Defaults to the session working directory when it is a project.',
        },
        path: { type: 'string', description: 'Absolute PNG path. Defaults to <project>/.godot/godot-devkit/shot.png.' },
        delay_ms: {
          type: 'integer',
          description: 'Wait this long before capturing, so a tween, animation or particle settle is visible. Default 0.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            ok: { type: 'boolean', required: true },
            path: { type: 'string' },
            width: { type: 'number' },
            height: { type: 'number' },
            project: { type: 'string' },
            port: { type: 'number' },
            error: { type: 'string' },
          },
        },
        render(_args, value) {
          if (!value.ok) return text(`error: ${value.error}`)
          return text(`${value.path} (${value.width}x${value.height})`)
        },
      },
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        if (Number.isInteger(args.delay_ms) && args.delay_ms > 0) {
          await sleep(Math.min(args.delay_ms, 60000), exec.signal)
          if (exec.signal && exec.signal.aborted) return { ok: false, error: 'cancelled' }
        }
        const target = await liveTarget(args, exec)
        if (!target.ok) return { ok: false, error: target.error }
        let path = typeof args.path === 'string' && args.path.trim() ? args.path.trim() : ''
        if (!path) {
          path = join(target.project || process.cwd(), '.godot', 'godot-devkit', 'shot.png')
        }
        mkdirSync(dirname(path), { recursive: true })
        const response = await bridgeCall(target.port, 'shot', { path }, 20000)
        if (!response.ok) return { ok: false, error: response.error, project: target.project, port: target.port }
        const result = response.result || {}
        return { ok: true, path: result.path, width: result.width, height: result.height, project: target.project, port: target.port }
      },
    }),

    defineTool({
      name: 'godot_tree',
      description:
        'Return the running scene tree as a compact nested structure, bounded by depth and node count. filter matches node name or class and prunes unrelated branches, so a large tree stays readable. Targets the project instance (pass project_path when several are running).',
      parameters: {
        project_path: {
          type: 'string',
          description: 'Project whose instance to talk to. Defaults to the session working directory when it is a project.',
        },
        depth: { type: 'integer', description: 'Levels below the root to include. Default 3.' },
        filter: { type: 'string', description: 'Case-insensitive substring of a node name or class to keep.' },
        max_nodes: { type: 'integer', description: 'Maximum nodes to include. Default 400.' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            ok: { type: 'boolean', required: true },
            tree: { type: 'json' },
            project: { type: 'string' },
            port: { type: 'number' },
            error: { type: 'string' },
          },
        },
        render(_args, value) {
          if (!value.ok) return text(`error: ${value.error}`)
          return text(JSON.stringify(value.tree, null, 1))
        },
      },
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        const target = await liveTarget(args, exec)
        if (!target.ok) return { ok: false, error: target.error }
        const response = await bridgeCall(
          target.port,
          'tree',
          {
            ...(Number.isInteger(args.depth) ? { depth: args.depth } : {}),
            ...(typeof args.filter === 'string' ? { filter: args.filter } : {}),
            ...(Number.isInteger(args.max_nodes) ? { max_nodes: args.max_nodes } : {}),
          },
          20000,
        )
        if (!response.ok) return { ok: false, error: response.error, project: target.project, port: target.port }
        return { ok: true, tree: response.result, project: target.project, port: target.port }
      },
    }),

    defineTool({
      name: 'godot_logs',
      description:
        'Read what a background instance wrote since the previous call. It returns only the new text, so repeated calls follow the console without rereading it; dropped marks output that overflowed the buffer. Targets the project instance (pass project_path when several are running).',
      parameters: {
        project_path: {
          type: 'string',
          description: 'Project whose instance to read. Defaults to the session working directory when it is a project.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            ok: { type: 'boolean', required: true },
            alive: { type: 'boolean' },
            stdout: { type: 'string' },
            stderr: { type: 'string' },
            dropped: { type: 'boolean' },
            project: { type: 'string' },
            error: { type: 'string' },
          },
        },
        render(_args, value) {
          if (!value.ok) return text(`error: ${value.error}`)
          return text(
            [
              value.alive ? 'instance running' : 'instance exited',
              value.stdout ? `stdout:\n${tail(value.stdout)}` : '',
              value.stderr ? `stderr:\n${tail(value.stderr)}` : '',
              value.dropped ? '(some output overflowed the buffer and was dropped)' : '',
            ]
              .filter(Boolean)
              .join('\n'),
          )
        },
      },
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        const target = await liveTarget(args, exec)
        if (!target.ok) return { ok: false, error: target.error }
        if (!target.key) return { ok: false, error: 'cannot match the live instance to a project; pass project_path', project: target.project }
        const output = readNewOutput(target.key)
        return { ...output, project: target.project }
      },
    }),
  ]

  for (const definition of tools) {
    ctx.effect(() => ctx.tools.register(definition))
  }

  // Never leave a game running because the plugin unloaded.
  ctx.effect(() => () => {
    void stopAll()
  })
}

/** Locate a C# project file one level deep. */
export function findCsproj(project) {
  try {
    const entry = readdirSync(project).find((name) => name.toLowerCase().endsWith('.csproj'))
    return entry ? join(project, entry) : ''
  } catch {
    return ''
  }
}
