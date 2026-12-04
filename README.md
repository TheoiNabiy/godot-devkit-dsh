# godot-devkit-dsh

Agent tools for a Godot 4 project, in five verbs: run, check, eval, shot, tree.

- **Channel** — `godot_run` runs a headless project to completion under a deadline
  and reports exit code, output tails and `file:line` diagnostics; `background`
  starts a live instance instead, `stop` ends the one this session started.
- **Verification** — `godot_check` parse-checks a GDScript file, builds a C#
  project, or runs the import pass.
- **Observation** — `godot_eval`, `godot_shot` and `godot_tree` talk to the
  running game over a small newline-JSON bridge.

Design rules this package follows:

1. **No vocabulary.** Engine APIs are reached through `godot_eval`, not through
   dozens of named commands that must be kept in sync with the engine.
2. **No system-prompt sections.** What a tool does belongs in its description and
   its parameters, once.
3. **No silent ownership.** The one project file this package touches is
   `addons/godot_devkit/bridge.gd` plus its autoload row; a file it did not write
   is reported, never overwritten, and the bridge is inert in exported builds.
4. **Bounded output.** Every tool returns a bounded tail plus the identifier
   needed to fetch more.

## Install

```
dsh plugin --profile desktop add github:TheoiNabiy/godot-devkit-dsh
```

Then restart DSH. The same route installs a tag or a local checkout:

```
dsh plugin --profile desktop add github:TheoiNabiy/godot-devkit-dsh#v0.1.0
dsh plugin --profile desktop add ./path/to/godot-devkit-dsh
```

Installing from the repository copies the package into the profile, so edits to a
local checkout do not reach DSH until it is installed again. The two settings are
`godotPath` (absolute engine executable; empty resolves `godot` on PATH) and
`port` (bridge port, default 9090).

## Layout

```
index.js            tool registrations
src/engine.js       process channel: argv, bounded run, error parsing
src/bridge.js       live channel: newline-JSON client, bridge install
src/instance.js     managed instances, ownership rules
godot/bridge.gd     the in-game bridge (copied into the project on demand)
fixtures/devkit-test  a minimal project for manual verification
```

See `docs/DETAIL.md` for usage and configuration.

Verification:

```sh
node test/engine.test.mjs        # diagnostics parsing, argv, project discovery
node test/bridge.test.mjs        # bridge install, autoload registration, path compare
node test/probe.mjs 9090         # manual: every verb against a running instance
```

The two `*.test.mjs` files are pure logic. `probe.mjs` needs a game started with
the bridge and is not part of the unit suite.
