# godot-devkit-dsh

Agent tools for a Godot 4 project, in seven verbs: run, check, logs, eval, shot,
tree, scan.

- **Channel** — `godot_run` runs a headless project to completion under a deadline
  and reports exit code, a diagnosis, output tails and `file:line` diagnostics;
  `background` starts a live instance instead, `stop` ends the one this session
  started, and `godot_logs` follows that instance's console incrementally.
- **Verification** — `godot_check` parse-checks a GDScript file, builds a C#
  project, runs the import pass, or runs a list of check scripts and summarizes
  them.
- **Observation** — `godot_eval`, `godot_shot` and `godot_tree` talk to the
  running game over a small newline-JSON bridge; `godot_scan` inventories a
  project without booting the engine.

A headless run refreshes the global class cache first when it is missing or older
than the newest script (`refresh: "auto"`), which is what makes `class_name`
identifiers resolve instead of pushing callers into redundant `preload` chains.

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
dsh plugin --profile desktop add github:TheoiNabiy/godot-devkit-dsh#v0.3.1
dsh plugin --profile desktop add ./path/to/godot-devkit-dsh
```

Installing from the repository copies the package into the profile, so edits to a
local checkout do not reach DSH until it is installed again. The profile settings
describe the machine, not the project:

- `engines` — the installed Godot executables, each as `{ name, path }`. Version
  and mono flavor are probed from `--version`; `version`/`mono` are a fallback
  for executables that cannot report one.
- `defaultEngine` — which alias wins when several engines fit a project.
- `port` — first bridge port; each project gets a stable slot above it.
- `godotPath` — deprecated single-executable fallback, still honored when it is
  the only candidate.

Which engine a project runs on is resolved per project: a committed
`godot-devkit.json` pins one (`{"engine": {"version": "4.7", "mono": true}}` or
`{"engine": {"name": "4.7-mono"}}`), otherwise the project's `config/features`
and C# markers select it from the inventory. Every result states the engine it
used, and a mismatch is an error that lists the candidates instead of silently
using another version.

## Layout

```
index.js            tool registrations
src/engine.js       process channel: argv, bounded run, error parsing
src/resolve.js      per-project engine facts: version strings, features, matching
src/lookup.js       probe and precedence: argument, project file, env, inventory
src/bridge.js       live channel: newline-JSON client, bridge install
src/instance.js     managed instances by project, port planning
godot/bridge.gd     the in-game bridge (copied into the project on demand)
fixtures/devkit-test  a minimal project for manual verification
```

See `docs/DETAIL.md` for usage and configuration.

Verification:

```sh
node test/engine.test.mjs        # diagnostics parsing, argv, project discovery
node test/bridge.test.mjs        # bridge install, autoload registration, path compare
node test/resolve.test.mjs       # version parsing, project expectations, matching
node test/lookup.test.mjs        # resolution precedence against a fake subprocess
node test/probe.mjs 9090         # manual: every verb against a running instance
```

The `*.test.mjs` files are pure logic. `probe.mjs` needs a game started with
the bridge and is not part of the unit suite.
