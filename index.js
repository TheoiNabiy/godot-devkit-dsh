/**
 * godot-devkit: the three things an agent actually needs from a game engine —
 * a process channel, static verification, and live observation.
 *
 * Deliberately small: five tools, no prompt sections, no vocabulary of engine
 * API aliases. Anything beyond these primitives is `godot_eval`.
 */
import { existsSync, mkdirSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import Schema from '@deepseek-ai/schemastery'
import { buildDotnetArgs, buildPlayArgs, buildRunArgs, resolveProject, runBounded, toRes } from './src/engine.js'
import { ensureBridge, request } from './src/bridge.js'
import { startInstance, stopAll, stopInstance } from './src/instance.js'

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
          return text(
            [
              header,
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

        if (args.background) {
          const bridge = ensureBridge(project.project)
          if (bridge.status === 'foreign') {
            return {
              ok: false,
              error: `${bridge.path} exists but was not written by godot-devkit. Move it aside, or use a project without a conflicting bridge.`,
            }
          }
          if (bridge.status === 'error') return { ok: false, error: bridge.error }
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
          return started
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
        return outcome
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
          },
        },
        render(_args, value) {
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
      async execute(args) {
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
