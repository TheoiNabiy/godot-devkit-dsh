# Godot devkit

Seven tools for driving a Godot 4 project from an agent, grouped by what they
actually provide rather than by engine API.

| Tool | Provides |
| --- | --- |
| `godot_run` | Process channel: run a project to completion, or start/stop a live instance |
| `godot_logs` | Process channel: incremental console read of the background instance |
| `godot_check` | Verification: GDScript parse check, C# build, import pass, or a check-script suite |
| `godot_eval` | Observation: evaluate GDScript in the running game |
| `godot_shot` | Observation: viewport to PNG, optionally after a delay |
| `godot_tree` | Observation: compact scene tree |
| `godot_scan` | Observation: static project inventory, no engine boot |

Anything the engine can do but these seven cannot is `godot_eval`. There is no
per-API vocabulary, no prompt section, and no state in the project beyond one
small bridge script.

## Running a batch job

`godot_run` always uses a headless engine and returns the exit code, a
`diagnosis` (ok, timeout, crash, signal, script-error, exit-nonzero), the tails of
both streams, and `file:line` diagnostics parsed from them. A run is bounded by
`timeout_ms`; a scene that never exits needs `frames`.

Before the run it refreshes the global class cache when it is missing or older
than the newest script — the state in which `class_name` identifiers are
unresolved and callers start writing `preload` chains instead. `refresh` accepts
`auto` (default), `always` and `never`; the result carries a `cache` block saying
whether it ran and why.

Script runs own their exit code, which makes an ordinary project check script the
natural unit of verification:

```
godot_run { script: "tools/check.gd" }        // exit 0 = pass
godot_run { scene: "tests/regression.tscn", frames: 600 }
```

## Verifying without running

```
godot_check { path: "scripts/player.gd" }     // parse check one file
godot_check {}                                 // C# build, or the import pass
godot_check { scripts: ["tools/a_check.gd", "tools/b_check.gd"] }
                                               // run each, report a pass/fail table
```

The suite runs the scripts in order with one `timeout_ms` budget each, keeps
going after a failure unless `stop_on_fail` is set, and returns the per-script
exit code, duration and diagnosis plus the aggregate counts.

## Observing a live game

```
godot_run { background: true }                 // starts the game, returns the port
godot_logs {}                                  // only what it wrote since the last call
godot_tree { filter: "Hud", depth: 4 }
godot_eval { code: "return get_tree().current_scene.name" }
godot_shot { delay_ms: 800 }                   // let a tween or animation settle
godot_run { stop: true }
```

## Orienting in a project

```
godot_scan {}                                  // main scene, autoloads, counts, class_name list
```

`godot_scan` reads files only: no engine boot, no project writes, no imports.

## Limitations

- The live channel needs one autoload. The bridge is written to
  `addons/godot_devkit/bridge.gd`, which Godot's default warning rules already
  exclude, and its autoload row is `GodotDevkitBridge`. A file at that path that
  this plugin did not write is reported and left untouched, never overwritten.
- The bridge refuses to listen in an exported release build, so a shipped game
  does not carry the channel.
- A port that already answers is adopted only when it reports the same project;
  otherwise the call fails. Only instances this session started are terminated.
- `godot_eval` compiles and runs the snippet in a temporary node: synchronous
  inspection and small state changes work, long-running work does not.
- `godot_shot` requires a real viewport, so it does not work on a headless run.

## Configuration

| Field | Default | Meaning |
| --- | --- | --- |
| `godotPath` | empty | Absolute path to the Godot executable. Empty resolves `godot` on PATH. |
| `port` | `9090` | Bridge port for the live channel. |
