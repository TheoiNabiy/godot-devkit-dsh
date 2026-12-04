/**
 * godot-devkit: the three things an agent actually needs from a game engine —
 * a process channel, static verification, and live observation.
 *
 * Seven tools, no prompt sections, no vocabulary of engine API aliases.
 * Anything beyond these primitives is `godot_eval`.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs'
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
import { ensureBridge, request } from './src/bridge.js'
import { readNewOutput, startInstance, stopAll, stopInstance } from './src/instance.js'

export const inject = ['subprocess', 'tools']

export const Config = Schema.object({
  godotPath: Schema.string().default(''),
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

export function apply(ctx, config) {
  const port = Number(config && config.port) || 9090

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

  async function resolveEngine() {
    const configured = config && typeof config.godotPath === 'string' ? config.godotPath.trim() : ''
    if (configured) {
      if (!existsSync(configured)) {
        return { error: `godotPath does not exist: ${configured}` }
      }
      return { path: configured }
    }
    try {
      return { path: await ctx.subprocess.resolveExecutable('godot') }
    } catch {
      return {
        error:
          'No Godot executable found. Set the godotPath option of this plugin, or put godot on PATH and retry.',
      }
    }
  }

  async function bridgeCall(cmd, params, timeoutMs) {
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

  /** Static project inventory: what exists, without booting the engine. */
  function scanProject(project) {
    const classes = []
    const scenes = []
    const scripts = { gd: 0, cs: 0, bytes: 0 }
    const resources = { tres: 0, res: 0 }
    const stack = [project]
    let seen = 0
    let truncated = false
    while (stack.length > 0) {
      const dir = stack.pop()
      let entries
      try {
        entries = readdirSync(dir, { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of entries) {
        if (seen++ > 8000) {
          truncated = true
          stack.length = 0
          break
        }
        const full = join(dir, entry.name)
        if (entry.isDirectory()) {
          if (!['.godot', '.git', 'node_modules', 'build', '.import'].includes(entry.name)) stack.push(full)
          continue
        }
        const rel = full.slice(project.length + 1).replace(/\\/g, '/')
        try {
          if (entry.name.endsWith('.gd')) {
            scripts.gd += 1
            const source = readFileSync(full, 'utf8')
            scripts.bytes += source.length
            const match = source.match(/^\s*class_name\s+([A-Za-z_]\w*)/m)
            if (match) classes.push({ name: match[1], path: rel })
          } else if (entry.name.endsWith('.cs')) {
            scripts.cs += 1
            scripts.bytes += statSync(full).size
          } else if (entry.name.endsWith('.tscn')) {
            const text = readFileSync(full, 'utf8')
            scenes.push({ path: rel, nodes: (text.match(/^\[node /gm) || []).length })
          } else if (entry.name.endsWith('.tres')) {
            resources.tres += 1
          } else if (entry.name.endsWith('.res')) {
            resources.res += 1
          }
        } catch {
          // an unreadable file only lowers the counts
        }
      }
    }
    let mainScene = ''
    let autoloads = []
    try {
      const lines = readFileSync(join(project, 'project.godot'), 'utf8').replace(/\r\n/g, '\n').split('\n')
      let section = ''
      for (const line of lines) {
        const header = line.match(/^\[(\w+)\]/)
        if (header) {
          section = header[1]
          continue
        }
        if (section === 'application') {
          const run = line.match(/^run\/main_scene="([^"]*)"/)
          if (run) mainScene = run[1]
        } else if (section === 'autoload') {
          const row = line.match(/^(\w+)="\*?(res:\/\/[^"]*)"/)
          if (row) autoloads.push({ name: row[1], path: row[2] })
        }
      }
    } catch {
      // a project without a readable project.godot still scans
    }
    scenes.sort((a, b) => a.path.localeCompare(b.path))
    classes.sort((a, b) => a.name.localeCompare(b.name))
    return {
      project,
      main_scene: mainScene,
      autoloads,
      scripts,
      resources,
      scenes_total: scenes.length,
      scenes: scenes.slice(0, 200),
      class_names: classes,
      truncated,
    }
  }

  const tools = [
    defineTool({
      name: 'godot_run',
      description:
        'Run a Godot project to completion and report what happened: exit code, output tails, and file:line diagnostics. Use it for a test scene or a script that quits; add frames when the scene never exits on its own. With background, start the game and keep it running for godot_eval, godot_shot and godot_tree; with stop, end the instance this session started. An instance started elsewhere is adopted, never terminated.',
      parameters: {
        project_path: {
          type: 'string',
          description: 'Project directory, or any path inside it. Defaults to the session working directory.',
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
        background: { type: 'boolean', description: 'Start the game and leave it running; returns the bridge port.' },
        stop: { type: 'boolean', description: 'Stop the instance this session started on the bridge port.' },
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
            duration_ms: { type: 'number' },
            stdout: { type: 'string' },
            stderr: { type: 'string' },
            errors: { type: 'json' },
            diagnosis: { type: 'string' },
            cache: { type: 'json' },
            port: { type: 'number' },
            external: { type: 'boolean' },
            stopped: { type: 'boolean' },
          },
        },
        render(_args, value) {
          if (value.stopped) return text('instance stopped')
          if (value.port !== undefined && value.exit_code === undefined) {
            return text(
              `background instance on port ${value.port}${value.external ? ' (adopted: started outside this session)' : ''}`,
            )
          }
          if (value.error) return text(`error: ${value.error}`)
          const header = value.timed_out
            ? `timed out after ${value.duration_ms} ms`
            : `exit ${value.exit_code} in ${value.duration_ms} ms`
          const cache = value.cache && value.cache.needed
            ? value.cache.refreshed
              ? `cache refreshed in ${value.cache.duration_ms} ms (${value.cache.reason})`
              : `cache refresh FAILED (${value.cache.reason})`
            : ''
          return text(
            [
              header,
              value.diagnosis && value.diagnosis !== 'ok' ? `diagnosis: ${value.diagnosis} — ${value.next || ''}` : '',
              cache,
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
          const stopped = await stopInstance(port)
          return stopped.ok ? { ok: true, stopped: true } : { ok: false, error: stopped.error }
        }
        const project = projectOf(args.project_path, exec)
        if (!project.ok) return { ok: false, error: project.error }
        const engine = await resolveEngine()
        if (engine.error) return { ok: false, error: engine.error }
        const refresh = typeof args.refresh === 'string' ? args.refresh : 'auto'
        const cache = await refreshClassCache({
          engine: engine.path,
          project: project.project,
          refresh,
          exec,
          timeoutMs: Number.isInteger(args.timeout_ms) ? args.timeout_ms : 120000,
        })

        if (args.background) {
          const bridge = ensureBridge(project.project)
          if (bridge.status === 'foreign') {
            return {
              ok: false,
              error: `${bridge.path} exists but was not written by godot-devkit. Move it aside, or use a project without a conflicting bridge.`,
              cache,
            }
          }
          if (bridge.status === 'error') return { ok: false, error: bridge.error, cache }
          const playArgs = buildPlayArgs({ project: project.project, scene: args.scene, args: args.args })
          const started = await startInstance({
            subprocess: ctx.subprocess,
            godot: engine.path,
            project: project.project,
            port,
            args: playArgs,
            waitMs: 25000,
            signal: exec.signal,
          })
          return { ...started, cache }
        }

        const outcome = await runBounded({
          subprocess: ctx.subprocess,
          argv: [engine.path, ...buildRunArgs({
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
        return { ...outcome, diagnosis: diagnosis.kind, next: diagnosis.hint, cache }
      },
    }),

    defineTool({
      name: 'godot_check',
      description:
        'Static verification without running the game: parse-check one GDScript file, build the C# project, or run the import pass. Returns file:line diagnostics and a boolean ok.',
      parameters: {
        project_path: {
          type: 'string',
          description: 'Project directory, or any path inside it. Defaults to the session working directory.',
        },
        path: {
          type: 'string',
          description: 'Project-relative .gd file to parse-check. Omit it to verify the whole project.',
        },
        timeout_ms: { type: 'integer', description: 'Terminate the check after this many milliseconds. Default 180000.' },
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
            errors: { type: 'json' },
            output: { type: 'string' },
            total: { type: 'number' },
            passed: { type: 'number' },
            failed: { type: 'number' },
            results: { type: 'json' },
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
              [`suite: ${value.passed}/${value.total} passed` + (value.failed ? `, first failure: ${value.results.find((row) => !row.ok).script}` : '')]
                .concat(rows)
                .join('\n'),
            )
          }
          const header = `${value.mode}: ${value.ok ? 'ok' : 'failed'} (exit ${value.exit_code})`
          return text(
            [header, value.errors && value.errors.length ? formatErrors(value.errors).trim() : '', value.output ? tail(value.output) : '']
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
        const engine = await resolveEngine()
        const timeoutMs = Number.isInteger(args.timeout_ms) ? args.timeout_ms : 180000
        const target = typeof args.path === 'string' ? args.path.trim() : ''

        if (Array.isArray(args.scripts) && args.scripts.length > 0) {
          if (engine.error) return { ok: false, error: engine.error }
          const list = args.scripts.slice(0, 50)
          const results = []
          for (const script of list) {
            if (exec.signal && exec.signal.aborted) break
            const outcome = await runBounded({
              subprocess: ctx.subprocess,
              argv: [engine.path, '--headless', '--path', project.project, '--script', toRes(script)],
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
          return { ...summary, mode: 'suite', results }
        }

        if (target && /\.gd$/i.test(target)) {
          if (engine.error) return { ok: false, error: engine.error }
          const outcome = await runBounded({
            subprocess: ctx.subprocess,
            argv: [engine.path, '--headless', '--path', project.project, '--check-only', '--script', toRes(target)],
            cwd: project.project,
            timeoutMs,
            signal: exec.signal,
          })
          return { ...outcome, mode: 'gdscript', ok: outcome.errors.length === 0 && !outcome.spawn_error }
        }

        const csproj = findCsproj(project.project)
        if (csproj) {
          let dotnet
          try {
            dotnet = await ctx.subprocess.resolveExecutable('dotnet')
          } catch {
            return { ok: false, error: 'this project has a .csproj but no dotnet executable is on PATH' }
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
          }
        }

        if (engine.error) return { ok: false, error: engine.error }
        const outcome = await runBounded({
          subprocess: ctx.subprocess,
          argv: [engine.path, '--headless', '--path', project.project, '--import'],
          cwd: project.project,
          timeoutMs,
          signal: exec.signal,
        })
        return { ...outcome, mode: 'import', ok: outcome.errors.length === 0 && !outcome.spawn_error }
      },
    }),

    defineTool({
      name: 'godot_eval',
      description:
        'Evaluate GDScript inside the running game and return its value as JSON. The snippet runs in a temporary node with access to the scene tree, so it fits inspection and small state changes better than any fixed vocabulary. Requires a running instance on the bridge port.',
      parameters: {
        code: {
          type: 'string',
          required: true,
          description: 'GDScript statements; the final expression or an explicit return is the result.',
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
        const response = await bridgeCall('eval', { code: args.code }, Number.isInteger(args.timeout_ms) ? args.timeout_ms : 15000)
        if (response.ok) {
          const result = response.result && typeof response.result === 'object' ? response.result.result : null
          return { ok: true, result }
        }
        return { ok: false, error: response.error }
      },
    }),

    defineTool({
      name: 'godot_shot',
      description:
        'Capture the running game viewport to a PNG and return its path, width and height. Read the file to look at it; no image data is inlined here.',
      parameters: {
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
        let target = typeof args.path === 'string' && args.path.trim() ? args.path.trim() : ''
        if (!target) {
          const info = await request(port, 'ping', {}, 1500)
          const project = info.ok && info.result && typeof info.result.project === 'string' ? info.result.project : ''
          target = join(project || process.cwd(), '.godot', 'godot-devkit', 'shot.png')
        }
        mkdirSync(dirname(target), { recursive: true })
        const response = await bridgeCall('shot', { path: target }, 20000)
        if (!response.ok) return { ok: false, error: response.error }
        const result = response.result || {}
        return { ok: true, path: result.path, width: result.width, height: result.height }
      },
    }),

    defineTool({
      name: 'godot_tree',
      description:
        'Return the running scene tree as a compact nested structure, bounded by depth and node count. filter matches node name or class and prunes unrelated branches, so a large tree stays readable.',
      parameters: {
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
            error: { type: 'string' },
          },
        },
        render(_args, value) {
          if (!value.ok) return text(`error: ${value.error}`)
          return text(JSON.stringify(value.tree, null, 1))
        },
      },
      isConcurrencySafe: () => false,
      async execute(args) {
        const response = await bridgeCall(
          'tree',
          {
            ...(Number.isInteger(args.depth) ? { depth: args.depth } : {}),
            ...(typeof args.filter === 'string' ? { filter: args.filter } : {}),
            ...(Number.isInteger(args.max_nodes) ? { max_nodes: args.max_nodes } : {}),
          },
          20000,
        )
        if (!response.ok) return { ok: false, error: response.error }
        return { ok: true, tree: response.result }
      },
    }),

    defineTool({
      name: 'godot_logs',
      description:
        'Read what a background instance wrote since the previous call. It returns only the new text, so repeated calls follow the console without rereading it; dropped marks output that overflowed the buffer.',
      parameters: {},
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
      async execute() {
        return readNewOutput(port)
      },
    }),

    defineTool({
      name: 'godot_scan',
      description:
        'Inventory a project without running it: main scene, autoloads, script and resource counts, scene sizes, and the global class_name list. Use it to orient in an unfamiliar project before opening files.',
      parameters: {
        project_path: {
          type: 'string',
          description: 'Project directory, or any path inside it. Defaults to the session working directory.',
        },
        max_scenes: { type: 'integer', description: 'Cap on the listed scenes. Default 200.' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            ok: { type: 'boolean', required: true },
            project: { type: 'string' },
            main_scene: { type: 'string' },
            autoloads: { type: 'json' },
            scripts: { type: 'json' },
            resources: { type: 'json' },
            scenes_total: { type: 'number' },
            scenes: { type: 'json' },
            class_names: { type: 'json' },
            truncated: { type: 'boolean' },
            error: { type: 'string' },
          },
        },
        render(_args, value) {
          if (!value.ok) return text(`error: ${value.error}`)
          const lines = [`project: ${value.project}`]
          if (value.main_scene) lines.push(`main scene: ${value.main_scene}`)
          lines.push(`scripts: ${value.scripts.gd} gd + ${value.scripts.cs} cs (${Math.round(value.scripts.bytes / 1024)} KB)`)
          lines.push(`scenes: ${value.scenes_total} | resources: ${value.resources.tres} tres + ${value.resources.res} res`)
          if (value.autoloads.length) lines.push(`autoloads: ${value.autoloads.map((entry) => entry.name).join(', ')}`)
          if (value.class_names.length) lines.push(`class_name (${value.class_names.length}): ${value.class_names.map((entry) => entry.name).join(', ')}`)
          const biggest = [...value.scenes].sort((a, b) => b.nodes - a.nodes).slice(0, 5)
          if (biggest.length) lines.push(`largest scenes: ${biggest.map((entry) => `${entry.path} (${entry.nodes} nodes)`).join(', ')}`)
          if (value.truncated) lines.push('(scan stopped at the file cap)')
          return text(lines.join('\n'))
        },
      },
      timeoutMs: 30000,
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const project = projectOf(args.project_path, exec)
        if (!project.ok) return { ok: false, error: project.error }
        const inventory = scanProject(project.project)
        const cap = Number.isInteger(args.max_scenes) ? args.max_scenes : 200
        return { ok: true, ...inventory, scenes: inventory.scenes.slice(0, cap) }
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
