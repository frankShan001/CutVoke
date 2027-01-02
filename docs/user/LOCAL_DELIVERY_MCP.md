# 本地启动与 MCP 接入

当前源码版的新工程使用[独立工程目录](PROJECT_DIRECTORIES.md)：工程库负责索引，素材、编辑数据、缓存和导出保存在各工程目录中。旧工程可在工程面板预览迁移，原库与素材会保留。

## 已构建桌面发行包（Windows / macOS / Linux）

[v0.3.7 正式版](https://github.com/frankShan001/CutVoke/releases/tag/v0.3.7)的四个桌面包均来自 [`556985cc`](https://github.com/frankShan001/CutVoke/commit/556985cc427114691677b953ec1adad0d30a4cdc)。按[安装说明](installation.md)核对同版本校验值，完整解压后，Windows 打开 `CutVoke.exe`，Mac 将 `CutVoke.app` 移到应用程序目录再打开，Linux x64 在目录中运行 `./cutvoke`。基础剪辑无需另装 Python、Node 或 FFmpeg。

Windows 与 Linux 包未签名。Mac 需 macOS 13 或更高版本，两个架构的应用均经 Developer ID 签名和 Apple 公证。如遇系统拦截，请保留具体警告，参阅[首次启动说明](installation.md#launch-the-current-macos-package)。Linux 基线为 Ubuntu 22.04 x64 / glibc 2.35+，需要桌面系统库和可用沙箱。保持沙箱开启，不使用 `--no-sandbox`。

Windows 默认数据根目录是 exe 旁的 `CutVoke Data`；Mac 为 `~/Library/Application Support/CutVoke/`；Linux 为 `${XDG_DATA_HOME:-~/.local/share}/CutVoke/`。首次启动后，使用该根目录下 `profile/mcp-config.json` 中的绝对内置引擎命令配置 MCP。它与桌面使用同一工程库，无需系统 Python。更新应用时保留数据与备份。托管测试未覆盖所有实体设备、音频和 GPU 环境。

请用 Finder 移动 CutVoke.app，重新打开后再复制 MCP 配置。测试中使用 AppleScript 移动应用后，生成的路径与安装目录不符。若遇此情况，请在外部客户端仅将 `command` 改为实际安装位置的绝对路径，例如 `/Applications/CutVoke.app/Contents/Resources/engine/cutvoke-engine`，保留原有的 `args` 和 `env`。

## Windows 源码双击启动

双击仓库根目录 `start-cutvoke.cmd` 默认启动桌面客户端；使用 `start-cutvoke.cmd --web` 启动浏览器编辑器。首次启动会准备 `.venv` 和 Python 依赖；缺少已构建 Web 编辑器时会使用 Node.js 构建。FFmpeg 与 FFprobe 需要可从 `PATH` 运行，`doctor` 会实际检查 H.264/AAC 编码和字幕、画面合成功能。

窗口输出本机编辑器地址；使用期间保留窗口，结束时在该窗口按 Ctrl+C。默认端口为 `8787`，默认工程库为 `%USERPROFILE%\.cutvoke\data\projects.sqlite`。

服务诊断日志位于所选工程库旁的 `logs/serve.jsonl`；指定 `serve --log` 可覆盖。

可在启动前设置：

```powershell
$env:CUTVOKE_PORT = "8799"
$env:CUTVOKE_DATA = "D:\CutVokeProjects"
$env:CUTVOKE_NO_BROWSER = "1"
.\start-cutvoke.cmd --web
```

重复启动只会复用**同一程序指纹、同一工程库**的服务。检测到源码更新或另一工程库时，启动器会显示旧进程 PID 和具体差异。请在旧启动窗口停止并重新启动，或选用空闲端口。启动器不会结束已有服务。

已启用会话令牌的 HTTP 服务，启动前通过 `CUTVOKE_TOKEN` 提供该令牌，供启动器进行身份查询；令牌不写入运行身份或诊断输出。

运行诊断：

```powershell
.venv\Scripts\python.exe -m cutvoke doctor --json
.venv\Scripts\python.exe -m cutvoke runtime --check --port 8787 --json
```

缺少必要依赖时 `doctor` 返回 `ok:false` 和非零退出码。语音识别与人物模型属于单独安装组件，诊断结果中的 `optionalDependencies` 表示 Python 组件是否安装，不表示模型已下载。

仅使用源码版 MCP 时，不需要构建浏览器编辑器。用 `python -m cutvoke doctor --mcp-only --json` 检查这种安装；默认 `doctor` 仍要求 Web 产物。`runtime.webDirectory:null` 表示未找到已构建网页，不表示 MCP 连接失败。需要浏览器界面时再在 `apps/editor` 执行 `npm ci` 和 `npm run build`。

默认 RenderService 与 `doctor` 按 PATH 顺序验证 FFmpeg/ffprobe，跳过空文件、无法启动或版本检查失败的候选；诊断中的 `rejectedCandidates` 保留路径和原因。显式传给 RenderService 的路径固定使用，不自动换成另一程序。缺少有效工具时媒体操作报错，但 `project_list` 仍可列举工程。修复文件或 PATH 后会重新检查；未变更文件的临时启动故障最多缓存三秒。其他独立音频/模型工具仍可能直接使用 PATH，遇到损坏占位应修正启动进程的 PATH 并重启，不能据此认为机器上的坏文件已被删除或所有功能都已恢复。

字幕渲染需要随 Python 包安装的 `fontTools`。首次使用某个字体和字重时，会从随包变量字体生成正确的 400/700 字重并原子缓存到系统临时目录 `cutvoke-caption-fonts`；后续导出复用缓存。可设置 `CUTVOKE_FONT_CACHE` 使用专用缓存目录。浏览器预览通过只读白名单 `/api/v1/fonts/NotoSansSC-VF.ttf` 和 `/api/v1/fonts/NotoSerifSC-VF.ttf` 加载同一字体来源。标题片段保留原有 ASS 渲染规则。

`GET /api/v1/runtime` 返回启动时固定的 `sourceFingerprint`、`processId`、`dataPath`、`dataDirectory`、`pythonExecutable` 和 `webDirectory`；同一身份附在 `capabilities.runtime`。磁盘源码变动不会改变旧进程报告的指纹。

## MCP 客户端配置

首次运行 `start-cutvoke.cmd` 准备环境后，在支持 stdio MCP 的客户端使用绝对 Python 路径。以下为 Codex `config.toml` 片段；按实际仓库与工程目录修改。`command`、`args` 和 `env` 配置形式已对照 [OpenAI 官方 MCP 文档](https://learn.chatgpt.com/docs/extend/mcp?surface=cli) 核对：

```toml
[mcp_servers.cutvoke]
command = 'D:\CutVoke\.venv\Scripts\python.exe'
args = ['-m', 'cutvoke', 'mcp']

[mcp_servers.cutvoke.env]
PYTHONPATH = 'D:\CutVoke\src'
PYTHONIOENCODING = 'utf-8'
```

Wheel 安装使用其虚拟环境的 Python，删除 `PYTHONPATH` 配置即可。`cutvoke-mcp --data ...`、`python -m cutvoke mcp --data ...` 和 `tools/dev/start-cutvoke-mcp.cmd --data ...` 使用相同持久化入口，默认自动检测源码/构建变化并切换到通过检查的新引擎，保持 MCP 连接。已提交的导出和预览任务由原进程完成，查询和取消仍可用，工程、租约与撤销历史保留。`runtime.autoReload` 可查看自动更新状态；安装尚未完整时会自动重试，编辑返回可重试的 `AUTO_UPDATE_PENDING`。已经运行的旧 MCP 首次接入此机制需要重连一次；之后普通引擎更新无需重连。启动器自身、安装包可执行文件或不兼容数据库变更仍需按升级流程重启；Web 服务独立重启。详见[运行时切换与边界](../production-workflow.md#runtime-changes--服务版本变化)。

MCP 与 Web 要共同编辑同一个工程，必须指向同一 `--data` 目录；端口仅属于 Web HTTP 服务，stdio MCP 不占用该端口。MCP 的 stdout 只输出 JSON-RPC，启动诊断与日志输出到 stderr。

## 智能体操作顺序

1. 用 `runtime` 确认版本与数据目录，先读 `editor_help({})`。用 `commands_list(includeSchemas=false)` 浏览轻量目录（保留描述与 `previewSupported`，省略 `params/inputSchema`），支持 `query/offset/limit`；选定后用 `commands_list(type=目标命令)` 或 `editor_help(topic=command, command=目标命令)` 获取完整参数。`includeSchemas` 默认 true，效果用 `effects_list`。`capabilities` 保留完整快照，可能超过客户端输出上限，不必每次全量拉取。
2. 使用 `project_summary` / `project_lookup` 获取当前 revision 与目标对象；需要完整内容时使用 `project_query`。
3. 先检查 `commands_list` 返回的目标命令的 `previewSupported`；为 true 时可用 `command_preview` 预演。导出、音频处理、创建或取消任务等外部副作用命令不能预演，应明确提交 `command_apply`。编辑多个对象前使用 `edit_lock` 获取租约。
4. `command_apply` 带上当前 `expectedRevision`、租约和可复用的 `commandId`。时间使用 `{ "num": "1", "den": "2" }`。
5. 每次成功编辑已事务保存到 SQLite。关闭、重新连接后可查询重开的工程，并通过 `history.undo` 撤销已保存编辑。
6. 释放租约；先用 `command_apply` 调用只读命令 `project.preflight`（`payload={}`，也可指定导出区间），读取 `changedEntities[0].report.readyToRender`。若为 false，根据 `errors` 定位缺失素材或 LUT、恢复后重新检查。它不会新增编辑 revision 或撤销点。
7. 就绪检查通过后，使用 `export` 输出绝对路径的 MP4。

参数错误以 `isError:true` 与结构化错误返回，客户端可修正后继续调用；版本冲突和业务错误保留 `retryable` / `committed` 信息。读取当前 revision 后再决定重试，不要盲目重复编辑。

## Wheel 交付

发布前必须构建 `apps/editor`，wheel 会包含 `cutvoke/web`、内置资源与审核文件。缺失 Web 产物时构建直接失败。安装到独立环境后运行：

Windows 可将仓库的 `tools/dev/start-cutvoke-wheel.cmd` 复制并放在交付 wheel 旁双击：它准备独立 `.venv`，安装该 wheel，再启动编辑器；检测 wheel 文件内容变更后会重新安装。无需源码仓库或 Node.js。FFmpeg/FFprobe 仍需预先加入 PATH。

```powershell
python -m venv .venv
.venv\Scripts\python.exe -m pip install .\cutvoke-0.1.0-py3-none-any.whl
.venv\Scripts\python.exe -m cutvoke doctor --json
.venv\Scripts\python.exe -m cutvoke launch
```

证据验证脚本分别为 `tools/verify/verify_delivery_mcp.py` 和 `tools/verify/verify_delivery_launcher.py`。验证使用独立数据目录与自动选择的空闲端口，只结束脚本自己启动的进程。
