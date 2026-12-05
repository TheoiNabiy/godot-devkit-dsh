# godot-devkit-dsh

[English](README.md) | 中文

在 agent 中驱动 Godot 4 项目：运行、验证并观测正在运行的游戏。引擎可执行文件
按项目选择，因此不同 Godot 版本、mono/.NET 或标准构建的项目可以同时使用。

## 工具

| 工具 | 用途 |
| --- | --- |
| `godot_run` | 无界面运行项目至结束，或启动、停止一个运行中的实例 |
| `godot_check` | 解析检查 GDScript、构建 C# 项目、执行导入，或运行检查脚本；会先刷新过期的 class 缓存 |
| `godot_logs` | 增量读取后台实例的控制台输出 |
| `godot_eval` | 在运行中的游戏里执行 GDScript |
| `godot_shot` | 截取游戏画面为 PNG |
| `godot_tree` | 读取运行中的场景树 |

所有工具都需要引擎进程。读取项目文件和编辑引擎清单不是工具：agent 已有文件
工具，配置属于 Configure 页面。

## 环境要求

- Godot 4，每个使用的版本/构建一个可执行文件（C# 项目需要 mono 构建）。
- 提供 `subprocess` 与 `tools` 服务的 DSH。

## 安装

```sh
dsh plugin --profile desktop add github:TheoiNabiy/godot-devkit-dsh
```

然后重启 DSH。安装指定 tag 或本地目录同理：

```sh
dsh plugin --profile desktop add github:TheoiNabiy/godot-devkit-dsh#v0.6.0
dsh plugin --profile desktop add ./path/to/godot-devkit-dsh
```

## 添加引擎

插件不内置任何可执行文件路径，需要添加这台机器上的引擎：

1. 打开 **Plugins → godot-devkit-dsh → 行 `tool-godot-devkit` → Configure**。
2. 粘贴 Godot 可执行文件路径，点 **Add**。资源管理器“复制为路径”带的引号会
   自动去掉。

`engines` 是 volatile 字段：保存后立即生效，不需要重启插件。插件首次使用某个
可执行文件时会运行 `--version` 探测版本，所以别名取一个自己认得的名字即可。
清单为空时会回退到 PATH 上的 `godot`，只有一个默认安装时无需任何配置。

引擎清单是配置而不是工具：agent 不会编辑它。找不到或无法使用引擎时，错误信息
会给出 Configure 路径；agent 若自己找到了可执行文件，也可以在某次调用中直接
传 `engine`。

## 按项目选择引擎

项目决定自己需要哪个引擎，profile 只记录这台机器上有哪些：

- `project.godot` 的 `config/features` 给出期望版本。
- `C#` 特征、`[dotnet]` 段或 `*.csproj`/`*.sln` 表示 C# 项目，需要 mono 构建。
- 项目可以提交 `godot-devkit.json` 固定选择：

```json
{ "engine": { "version": "4.7", "mono": true } }
```

也可以按清单别名或可执行文件路径：

```json
{ "engine": { "name": "4.7-mono" }, "port": 9131 }
```

只有唯一匹配的已配置引擎会被使用。没有匹配或匹配到多个时直接报错并列出候选，
不会静默换用其他版本。单次覆盖可用 `godot_run { engine: "4.7-mono" }`（或绝对
路径），或设置 `GODOT_DEVKIT_ENGINE`。

`engines` 有内容时它就是唯一来源；清单为空时回退到 PATH 上的 `godot`。仍不
匹配项目时，运行或检查会报错，并在错误里给出从项目读到的引擎期望。profile
不再保存任何引擎选择。

## 使用

运行场景或检查脚本至结束：

```js
godot_run { scene: "tests/regression.tscn", frames: 600 }
godot_run { script: "tools/check.gd" }          // exit 0 表示通过
```

启动游戏并观测：

```js
godot_run { background: true }
godot_logs {}
godot_tree { filter: "Hud", depth: 4 }
godot_eval { code: "return get_tree().current_scene.name" }
godot_shot { delay_ms: 800 }
godot_run { stop: true }
```

检查或准备项目：

```js
godot_check { path: "scripts/player.gd" }       // 解析检查单个文件
godot_check {}                                  // C# 构建，或导入
```

每个运行中的项目有独立实例和桥接端口。观测类工具支持 `project_path`；同时运行
多个项目时应传入，避免读写到另一个游戏。

## 行为说明

- 运行前会在 class 缓存缺失或比最新脚本旧时刷新它（`refresh: "auto"`），保证
  `class_name` 能解析；`godot_check` 的解析检查和脚本套件也做同样的预刷新。
- `godot_run { background: true }` 默认等待桥接 25 秒；`wait_ms` 可调（1–300 秒）。
- 工具输出有上限；完整输出仍可通过 `godot_logs` 和实例控制台查看。
- 实时通道由一个 autoload 和 `addons/godot_devkit/bridge.gd` 组成。该路径下若
  存在并非本插件写入的文件，只报告、不覆盖。导出的发布版本中桥接不会启用。
- 只有本会话启动的实例会被终止。端口上已有服务时，只有它报告同一项目才会被
  接管，否则直接失败，避免操作到错误的游戏。
- `godot_shot` 需要真实视口，无界面运行下不可用。
- `godot_eval` 返回显式 `return` 的值；只有最后一行表达式时不会捕获。

## 开发

```sh
node test/engine.test.mjs     # argv、诊断解析、项目发现
node test/bridge.test.mjs     # 桥接安装与 autoload 注册
node test/resolve.test.mjs    # 版本解析、项目期望、匹配
node test/lookup.test.mjs     # 引擎解析优先级
node test/probe.mjs 9090      # 手动：对运行中实例测试所有动词
```

## 许可证

MIT
