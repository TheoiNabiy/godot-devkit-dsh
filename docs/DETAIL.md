# Godot devkit

Five tools for driving a Godot 4 project from an agent, grouped by what they
actually provide rather than by engine API.

| Tool | Provides |
| --- | --- |
| `godot_run` | Process channel: run a project to completion, or start/stop a live instance |
| `godot_check` | Verification: GDScript parse check, C# build, or project import pass |
| `godot_eval` | Observation: evaluate GDScript in the running game |
| `godot_shot` | Observation: viewport to PNG |
| `godot_tree` | Observation: compact scene tree |

Anything the engine can do but these five cannot is `godot_eval`. There is no
per-API vocabulary, no prompt section, and no state in the project beyond one
small bridge script.

## Running a batch job

`godot_run` always uses a headless engine and returns the exit code, the tails of
both streams, and `file:line` diagnostics parsed from them. A run is bounded by
`timeout_ms`; a scene that never exits needs `frames`.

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
```

## Observing a live game

```
godot_run { background: true }                 // starts the game, returns the port
godot_tree { filter: "Hud", depth: 4 }
godot_eval { code: "return get_tree().current_scene.name" }
godot_shot {}
godot_run { stop: true }
```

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
