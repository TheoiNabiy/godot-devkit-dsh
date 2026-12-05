# godot-devkit-dsh

[English](README.md) | [中文](README.zh-CN.md)

Drive a Godot 4 project from an agent: run it, verify it, and inspect the
running game. The engine executable is chosen per project, so projects on
different Godot versions — mono/.NET or standard — can run side by side.

## Tools

| Tool | Purpose |
| --- | --- |
| `godot_run` | Run a project headlessly to completion, or start and stop a live instance |
| `godot_check` | Parse-check a GDScript file, build the C# project, run the import pass, or run a script suite; a stale class cache is refreshed first |
| `godot_logs` | Follow the background instance's console incrementally |
| `godot_eval` | Evaluate GDScript inside the running game |
| `godot_shot` | Capture the game viewport to a PNG |
| `godot_tree` | Read the running scene tree |

Every tool needs the engine process. Reading project files and editing the
engine inventory are not tools: the agent already has file tools, and setup
belongs to the Configure page.

## Requirements

- Godot 4, one executable per version/flavor you use (mono for C# projects).
- DSH with the `subprocess` and `tools` services.

## Install

```sh
dsh plugin --profile desktop add github:TheoiNabiy/godot-devkit-dsh
```

Restart DSH. A tag or a local checkout installs the same way:

```sh
dsh plugin --profile desktop add github:TheoiNabiy/godot-devkit-dsh#v0.6.0
dsh plugin --profile desktop add ./path/to/godot-devkit-dsh
```

## Add your engines

No executable path is bundled. Add what this machine has:

1. Open **Plugins → godot-devkit-dsh → row `tool-godot-devkit` → Configure**.
2. Paste the path to a Godot executable and press **Add**. Quotes from
   Explorer's **Copy as path** are stripped automatically.

`engines` is a volatile field: a saved entry applies without restarting the
plugin. The plugin probes each executable with `--version` on first use, so the
alias only has to be something you recognize. If the inventory is empty,
`godot` on PATH is used instead, so a single default install needs no setup.

The inventory is configuration, not a tool: the agent never edits it. A
missing or unusable engine is reported with the Configure path, and an agent
that found an executable can pass it directly as `engine` for one call.

## Pick an engine per project

The project decides which engine it needs; the profile only lists what exists.

- `project.godot`'s `config/features` gives the expected version.
- The `C#` feature tag, a `[dotnet]` section, or `*.csproj`/`*.sln` mark a C#
  project, which needs a mono build.
- A committed `godot-devkit.json` can pin the choice:

```json
{ "engine": { "version": "4.7", "mono": true } }
```

or by alias, or by executable path:

```json
{ "engine": { "name": "4.7-mono" }, "port": 9131 }
```

The single configured engine that matches is used. No match, or more than one,
is an error that lists the candidates; the plugin never silently uses another
version. Override one call with `godot_run { engine: "4.7-mono" }` (or an
absolute executable path), or set `GODOT_DEVKIT_ENGINE`.

When the inventory has entries it is the only source. With an empty inventory,
`godot` on PATH is tried; if that does not match the project either, a run or
check reports the candidates and the expectation it read from the project. The
profile never stores an engine selection.

## Use

Run a scene or a check script to completion:

```js
godot_run { scene: "tests/regression.tscn", frames: 600 }
godot_run { script: "tools/check.gd" }          // exit 0 = pass
```

Start a game and inspect it:

```js
godot_run { background: true }
godot_logs {}
godot_tree { filter: "Hud", depth: 4 }
godot_eval { code: "return get_tree().current_scene.name" }
godot_shot { delay_ms: 800 }
godot_run { stop: true }
```

Check or prepare a project:

```js
godot_check { path: "scripts/player.gd" }       // parse check one file
godot_check {}                                  // C# build, or the import pass
```

Each live project gets its own instance and bridge port. Observation tools take
`project_path`; when several projects run at once, pass it so a call cannot read
or drive the wrong game.

## Behavior worth knowing

- A run refreshes the global class cache first when it is missing or older than
  the newest script (`refresh: "auto"`), which keeps `class_name` identifiers
  resolvable. `godot_check` does the same for a parse check or script suite.
- `godot_run { background: true }` waits 25 seconds for the bridge by default;
  `wait_ms` raises or lowers that deadline (1–300 seconds).
- Tool results are bounded. The full streams remain readable through
  `godot_logs` and the instance console.
- The live channel is one autoload plus `addons/godot_devkit/bridge.gd`. A file
  at that path that this plugin did not write is reported and left untouched.
  The bridge is inert in exported release builds.
- Only instances this session started are terminated. A port that already
  answers is adopted only when it reports the same project; otherwise the call
  fails instead of driving the wrong game.
- `godot_shot` needs a real viewport, so it does not work on a headless run.
- `godot_eval` returns the value of an explicit `return`; a bare final
  expression is not captured.

## Development

```sh
node test/engine.test.mjs     # argv, diagnostics parsing, project discovery
node test/bridge.test.mjs     # bridge install and autoload registration
node test/resolve.test.mjs    # version parsing, project expectations, matching
node test/lookup.test.mjs     # engine resolution precedence
node test/probe.mjs 9090      # manual: every verb against a running instance
```

## License

MIT
