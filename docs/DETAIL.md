# Godot devkit

Run, verify and inspect Godot 4 projects from an agent. The engine is chosen per
project, so several versions or mono/non-mono builds can run side by side.

**Tools**: `godot_run` · `godot_check` · `godot_logs` · `godot_eval` ·
`godot_shot` · `godot_tree`

## Setup

1. Install the bundle and restart DSH.
2. Open **Plugins → godot-devkit-dsh → row `tool-godot-devkit` → Configure** and
   add the path to a Godot executable. No path is bundled.
3. Optionally pin a project with `godot-devkit.json`:

```json
{ "engine": { "version": "4.7", "mono": true } }
```

## Notes

- Every tool needs the engine process. Reading project files and editing the
  engine inventory stay with the agent's file tools and the Configure page.
- A parse check refreshes a stale class cache first, like a run does.
- Exactly one configured engine must match; otherwise the candidates are listed.
  `godot_run { engine: "..." }` overrides one call.
- Each live project has its own instance and port; pass `project_path` to the
  observation tools when several run at once.
- `godot_shot` needs a window; it does not work headless.

Full usage: [README](README.md).

## 中文

安装后到 **Plugins → godot-devkit-dsh → 行 `tool-godot-devkit` → Configure**
填入 Godot 可执行文件路径。项目可用 `godot-devkit.json` 固定引擎版本；多项目
各自独立实例与端口，观测时传 `project_path`。完整用法见 README。
