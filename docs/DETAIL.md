# Godot devkit

Run, verify and inspect a Godot 4 project from an agent. The engine is resolved
per project, so different Godot versions and mono/non-mono builds can coexist.

## Tools

| Tool | Purpose |
| --- | --- |
| `godot_run` | Run a project headlessly, or start and stop a live instance |
| `godot_check` | GDScript parse check, C# build, import pass, or a script suite |
| `godot_logs` | Follow the background instance's console |
| `godot_eval` | Evaluate GDScript in the running game |
| `godot_shot` | Capture the viewport to a PNG |
| `godot_tree` | Read the running scene tree |
| `godot_scan` | Inventory a project without booting the engine |
| `godot_engine` | List, add or remove engine executables |

## Setup

1. Install the bundle and restart DSH.
2. Open **Plugins → godot-devkit-dsh → row `tool-godot-devkit` → Configure**,
   paste the path to a Godot executable, and press **Add**. The list starts
   empty; no local path is bundled.
3. To pin a project to one build, commit a `godot-devkit.json`:

```json
{ "engine": { "version": "4.7", "mono": true } }
```

## Engine selection

- The expected version comes from `project.godot`'s `config/features`; the `C#`
  feature tag, `[dotnet]`, or `*.csproj`/`*.sln` mark a C# project.
- A `godot-devkit.json` can pin `engine.version` and `engine.mono`, or an
  `engine.name` / `engine.path` from the inventory.
- Exactly one configured engine must match. Zero or several matches report the
  candidates instead of silently using another version. Override one call with
  `godot_run { engine: "..." }` or `GODOT_DEVKIT_ENGINE`.

## Live projects

Each project gets its own instance and bridge port. `godot_eval`, `godot_shot`,
`godot_tree` and `godot_logs` take `project_path`; `godot_run { stop: true }`
stops that project's instance. Only instances this session started are stopped.

## Limits

- `godot_shot` needs a window; it does not work on a headless run.
- The live channel is one autoload plus `addons/godot_devkit/bridge.gd`; a file
  this plugin did not write at that path is reported, never overwritten. The
  bridge is inert in exported release builds.
- Tool output is bounded; full streams stay in the instance console.

## 中文

在 agent 中运行、验证与观测 Godot 4 项目，引擎按项目解析，不同版本与 mono/非
mono 构建可以并存。

- **添加引擎**：Plugins → godot-devkit-dsh → 行 `tool-godot-devkit` → Configure，
  粘贴可执行文件路径后点 Add；插件不预置任何本地路径。
- **按项目选引擎**：`project.godot` 的 `config/features` 与 C# 标记决定期望，
  项目可用 `godot-devkit.json` 固定版本/构建或清单中的别名。只有唯一匹配时使用，
  否则报错并列出候选。
- **多项目并行**：每个项目独立实例与端口；观测类工具用 `project_path` 定位，
  `stop` 只停该项目的实例；截图需要窗口。

完整用法见 README。
