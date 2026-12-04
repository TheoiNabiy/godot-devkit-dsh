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

See `docs/DETAIL.md` for usage and configuration. Run `node --test test/` for the
pure-logic tests.
