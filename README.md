# godot-devkit-dsh

Drive a Godot 4 project from an agent: run it, verify it, and inspect the
running game. The engine executable is chosen per project, so projects on
different Godot versions — mono/.NET or standard — can run side by side.

## Tools

| Tool | Purpose |
| --- | --- |
| `godot_run` | Run a project headlessly to completion, or start and stop a live instance |
| `godot_check` | Parse-check a GDScript file, build the C# project, run the import pass, or run a script suite |
| `godot_logs` | Follow the background instance's console incrementally |
| `godot_eval` | Evaluate GDScript inside the running game |
| `godot_shot` | Capture the game viewport to a PNG |
| `godot_tree` | Read the running scene tree |
| `godot_scan` | Inventory a project without booting the engine |
| `godot_engine` | List, add or remove engine executables |

## Requirements

- Godot 4, one executable per version/flavor you use (mono for C# projects).
- DSH with the `subprocess` and `tools` services.

## Install

```sh
dsh plugin --profile desktop add github:TheoiNabiy/godot-devkit-dsh
```

Restart DSH. A tag or a local checkout installs the same way:

```sh
dsh plugin --profile desktop add github:TheoiNabiy/godot-devkit-dsh#v0.4.3
dsh plugin --profile desktop add ./path/to/godot-devkit-dsh
```

## Add your engines

No executable path is bundled. Add what this machine has:

1. Open **Plugins → godot-devkit-dsh → row `tool-godot-devkit` → Configure**.
2. Paste the path to a Godot executable and press **Add**.

From an agent, `godot_engine` edits the same inventory:

```js
godot_engine { action: "add", path: "<path to your Godot executable>" }
godot_engine { action: "list" }
```

`engines` is a volatile field: a saved entry applies without restarting the
plugin. Adding a path probes `<engine> --version` and stores `{ name, path }`;
the alias defaults to `<version>-<mono|standard>`. `save: false` previews a
change without writing it.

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
version. Override one call with `godot_run { engine: "4.7-mono" }`, or set
`GODOT_DEVKIT_ENGINE`.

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
godot_scan {}                                   // project inventory and engine expectation
```

Each live project gets its own instance and bridge port. Observation tools take
`project_path`; when several projects run at once, pass it so a call cannot read
or drive the wrong game.

## Behavior worth knowing

- A run refreshes the global class cache first when it is missing or older than
  the newest script (`refresh: "auto"`), which keeps `class_name` identifiers
  resolvable.
- Tool results are bounded. The full streams remain readable through
  `godot_logs` and the instance console.
- The live channel is one autoload plus `addons/godot_devkit/bridge.gd`. A file
  at that path that this plugin did not write is reported and left untouched.
  The bridge is inert in exported release builds.
- Only instances this session started are terminated. A port that already
  answers is adopted only when it reports the same project; otherwise the call
  fails instead of driving the wrong game.
- `godot_shot` needs a real viewport, so it does not work on a headless run.

## Development

```sh
node test/engine.test.mjs     # argv, diagnostics parsing, project discovery
node test/bridge.test.mjs     # bridge install and autoload registration
node test/resolve.test.mjs    # version parsing, project expectations, matching
node test/lookup.test.mjs     # engine resolution precedence
node test/probe.mjs 9090      # manual: every verb against a running instance
```

## 中文

在 agent 中运行、验证与观测 Godot 4 项目。引擎可执行文件按项目选择，因此不同
Godot 版本、mono 或非 mono 的项目可以同时使用。

- **工具**：`godot_run`（运行/启停实例）、`godot_check`（GDScript 检查、C#
  构建、导入）、`godot_logs`、`godot_eval`、`godot_shot`、`godot_tree`、
  `godot_scan`、`godot_engine`（引擎清单）。
- **安装**：`dsh plugin --profile desktop add github:TheoiNabiy/godot-devkit-dsh`，
  然后重启 DSH。
- **添加引擎**：Plugins → godot-devkit-dsh → 行 `tool-godot-devkit` → Configure，
  粘贴可执行文件路径并点 Add；也可以用 `godot_engine { action: "add", path: "…" }`。
  插件不预置任何本地路径，`engines` 是 volatile 字段，保存后立即生效。
- **按项目选引擎**：`project.godot` 的 `config/features` 和 C# 标记决定期望版本与
  构建类型；项目可提交 `godot-devkit.json` 固定 `engine.version`/`engine.mono`、
  `engine.name` 或 `engine.path`。只有唯一匹配时才使用，0 个或多个匹配直接报错
  并列出候选。
- **多项目并行**：每个项目独立实例与端口；`godot_logs`/`godot_eval`/`godot_shot`/
  `godot_tree` 用 `project_path` 指定项目，`godot_run { stop: true }` 只停该项目。

## License

MIT
