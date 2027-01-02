<div align="center">

<img src="docs/images/readme/banner.svg" alt="CutVoke 开源 AI 视频剪辑软件" width="100%" />

# CutVoke — 开源 AI 视频剪辑软件，人和 AI Agent 共用一条时间线

**你的素材，你的 AI，同一条可编辑时间线。**

*一款本地优先（Local-First）的开源视频剪辑软件。人类创作者与 AI Agent 共享同一条非破坏性时间线——既能用可视化界面精细打磨每一帧，也能接入外部 AI Agent，通过 MCP 辅助粗剪、字幕与特效，并支持社区共建可复用的特效生态。*

[![Release](https://img.shields.io/github/v/release/frankShan001/CutVoke?include_prereleases&label=Release&color=blue)](https://github.com/frankShan001/CutVoke/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)
[![Python 3.10+](https://img.shields.io/badge/Python-3.10%2B-3776AB?logo=python&logoColor=white)](pyproject.toml)
[![MCP Ready](https://img.shields.io/badge/MCP-Agent--Native-8A2BE2)](docs/user/LOCAL_DELIVERY_MCP.md)
[![frankShan001/CutVoke MCP server](https://glama.ai/mcp/servers/frankShan001/CutVoke/badges/score.svg)](https://glama.ai/mcp/servers/frankShan001/CutVoke)
[![FFmpeg](https://img.shields.io/badge/Engine-FFmpeg-007808?logo=ffmpeg&logoColor=white)](https://ffmpeg.org/)

[**English**](README.md) | [**简体中文**](README.zh-CN.md)

[下载桌面版](https://github.com/frankShan001/CutVoke/releases) · [v0.3.7 Preview 1 更新](https://github.com/frankShan001/CutVoke/releases/tag/v0.3.7-preview.1) · [剪辑武器库](#剪辑武器库) · [观看剪辑案例](examples/showcases/) · [接入 AI Agent](docs/user/agent-skill.zh-CN.md) · [贡献社区特效](CONTRIBUTING.zh-CN.md) · [社区贡献者](#社区贡献者) · [保存自己的特效预设](docs/user/effect-contributing.zh-CN.md#边剪辑边创作无需开发环境) · [文档](https://frankshan001.github.io/CutVoke/) · [常见问题](#常见问题)

</div>

<p align="center">
  <img src="examples/showcases/chase-the-light/previews/motorcycle-case_zh-CN.gif" alt="AI 生成的原始镜头与 CutVoke 剪辑成片对比" width="92%" />
</p>

> **CutVoke 是一款开源、本地运行的视频剪辑软件：你的 AI Agent 通过 MCP 直接剪时间线，你也能打开同一条时间线随时手动修改。**
> CutVoke 支持 **Windows · macOS · Linux**，本地剪辑无需账号，源码采用 MIT 协议。你可以选择自己的 AI Agent；外部 AI 服务可能有独立的账号、费用与数据政策。
> 适用于 Claude Code、Codex、Cursor、Claude Desktop 以及任何 MCP 客户端。
> 如果你在找可以让 AI 来剪的开源剪辑软件（类似剪映 / CapCut 的开源替代），或者一个用于视频剪辑的 MCP 服务器，CutVoke 就是为这个场景做的。

**30 秒接入你的 Agent**

1. [按平台下载 CutVoke](docs/user/installation.md) 并启动一次。
2. 打开数据目录下的 `profile/mcp-config.json`（Windows 便携版：exe 旁的 `CutVoke Data`；macOS：`~/Library/Application Support/CutVoke/`；Linux：`${XDG_DATA_HOME:-~/.local/share}/CutVoke/`）。里面已经写好了内置引擎的命令，不需要另装 Python。
3. 把其中的 `cutvoke` 配置加到你的 Agent：[Claude Code](docs/integrations/claude-code.md) · [Codex](docs/integrations/codex.md) · [Cursor](docs/integrations/cursor.md)。然后直接说："先标出长停顿，给我看建议剪切区间；确认后加字幕、出一个 9:16 竖版，导出前先看几帧。"

⭐ **觉得有用的话，点个 Star 能让更多创作者找到它。**

## 当前桌面预览版

[Windows x64 与 Linux x64：v0.3.7 Preview 1](https://github.com/frankShan001/CutVoke/releases/tag/v0.3.7-preview.1)，包含音频分离、变速导出修复和选区 SRT。[macOS Apple Silicon 与 Intel：v0.3.6 Preview](https://github.com/frankShan001/CutVoke/releases/tag/v0.3.6)；可下载的 Mac 包仅有临时签名，未公证，新版 Mac 包暂未发布。

**可编辑工程交接：** Windows/Linux v0.3.7 Preview 1 导出的 `.cvkpkg` 均为格式 5，当前可下载的 macOS v0.3.6 无法打开。交接前先核对接收方版本；如果只审片，可另发 MP4（需要时附 SRT），这不等同于可编辑工程。见[安装与兼容性说明](docs/user/installation.md)。

## v0.3.6 预览版更新速览（历史）

- **更可靠的素材处理**：修复透明 VP8/VP9 WebM 合成、损坏缩略图/波形缓存重建、短音频导出尾部及导出路径编辑问题。
- **更安全的人机协作**：显式人工接管、租约修改记录审阅、本地音频检查，以及可编辑的生成源码交接。
- **剪辑可靠性改进**：改善原生试听启动、过期关键帧选择和取消处理；部分间歇性播放问题仍在排查。
- **四种下载包**：Windows x64、Linux x64、macOS Apple Silicon 与 Intel。见[发布说明与已验证下载](https://github.com/frankShan001/CutVoke/releases/tag/v0.3.6)。

> **下载版与源码的区别：** v0.3.6 是冻结的预览版，不等于当前 `main`。后续工程格式迁移和缩略图寻帧变更**不包含在本版中**。源码 `main` 已能识别旧工程，让用户选择**转换副本并打开**或**关闭**，保留原工程。需要与下载版一致的文档时，请查看 [v0.3.6 源码树](https://github.com/frankShan001/CutVoke/tree/v0.3.6)；仓库中未特别标注的文档跟随 `main`。

### 更新前请留意

先关闭 CutVoke，备份工程与素材。在自己的工程验证完成前，保留旧版应用。

- **四平台 v0.3.6 下载包均未启用导出窗口缓存复用。** 普通导出可用，但失败重试不能从已完成的窗口继续。这与代码视频生成缓存是不同机制。
- 间歇性试听/键盘超时，以及拆分后左裁剪导致的手动关键帧错位尚未完全解决。Linux 导出测试中出现竖屏长字幕左右裁切；其他平台及预览一致性尚未验证。交付成片前请重点检查这些情况。
- 实际打包应用与离线 MCPB 检查通过，不代表真实客户端安装、跨版本迁移、实体设备或隔离下载后的首次启动均已验证。macOS 包采用临时完整性签名，**未进行 Developer ID 签名或公证**。见[完整发布限制](https://github.com/frankShan001/CutVoke/releases/tag/v0.3.6)。

## 观看产品介绍

<p>
  <a href="https://www.bilibili.com/video/BV18VHA62EZ1/"><img src="docs/images/readme/platform-links/bilibili.svg" alt="Bilibili" width="140" height="44" /></a>
  &nbsp;
  <a href="https://www.youtube.com/watch?v=2--4_XO15RI"><img src="docs/images/readme/platform-links/youtube.svg" alt="YouTube" width="148" height="44" /></a>
</p>

## 为什么选择 CutVoke？

市面上大多数 AI 视频工具只能给你一个“无法修改”的黑盒 MP4 成片——哪怕只有一个镜头切错了、一行字幕写错了，你也只能重新抽卡或者导出到传统剪辑软件里重头再来；而完全用传统剪辑软件手动切气口、对字幕、K 关键帧，又极其耗费精力。

**CutVoke 把控制权交还给你。** 在这里，人类创作者与 AI Agent 操作的是**同一条可随时修改的多轨时间线**：

| 创作痛点 | 传统非线性剪辑软件 | 黑盒 AI 视频生成工具 | CutVoke（人机共享时间线） |
| :--- | :--- | :--- | :--- |
| **粗剪与素材组装** | 手动逐段拉片、切片、排列轨道 | 一键成片，但无法干预内部镜头 | AI Agent 自动完成多轨粗剪与卡点；你随时在界面中微调任意一帧 |
| **后期修改与精修** | 100% 精细可控，但极其耗时 | 只能重写提示词重新生成 | 支持按台词删减片段、鼠标拖拽修剪、调关键帧，或让 AI 局部修补指定轨道 |
| **字幕生成与对轴** | 手动打轴或依赖付费云端识别 | 字幕直接烧死在画面中无法修改 | 内置本地 ASR 离线语音识别，生成独立可编辑字幕轨并自由调整样式 |
| **转场与视觉特效** | 复杂的节点编排或封闭式商业插件 | 画面伪影多，效果不可控 | 参数化、可复用的开源社区特效配方（[`effects/`](effects/)） |
| **隐私安全与成本** | 商业软件订阅昂贵，工程格式封闭 | 素材需上传云端，按分钟扣取算力费 | **100% 本地优先**，基于本地 FFmpeg 渲染导出 MP4 + 开放工程文件 |

<div align="center">
  <img src="docs/images/readme/zh-CN/editor-overview.png" alt="CutVoke 编辑器界面概览" width="95%" />
</div>

| 可视化字幕精修与按文本剪辑 | 社区可复用转场与视觉特效 |
| :---: | :---: |
| <img src="docs/images/readme/zh-CN/caption-editing.png" alt="CutVoke 字幕编辑界面" width="100%" /> | <img src="docs/images/readme/zh-CN/community-transition.png" alt="CutVoke 社区转场与特效" width="100%" /> |
| 离线识别语音生成独立字幕轨，支持按词/按句联动删减音画与调整动画样式 | 在任意剪切点一键应用参数化的社区转场与滤镜配方 |

## 看看两个完整剪辑案例

先看原始素材，再看完整剪辑。两个案例都提供 **中英文视频、原始素材和可编辑工程**；可直接播放下方带声音的视频，也可下载对应 MP4。

### 01 · 逐光而行

**摩托短片 · 31.6 秒 · 横屏**

https://github.com/user-attachments/assets/5647c4b6-2b2b-45db-bda4-e6ad83a4eca3

[下载带声音的中文对比片](https://raw.gitcode.com/shansjl/CutVoke/blobs/d7c695df7edf271d4964701c6dd297e1e2b1ec05/examples/showcases/chase-the-light/videos/motorcycle-case_zh-CN.mp4) · [打开仓库视频页](examples/showcases/chase-the-light/videos/motorcycle-case_zh-CN.mp4)

**看这些效果：** 移动遮罩、碎片重构、光源锚点跟踪、多层光影和动态文字。先展示四段 MiniMax 原始镜头，再播放 22.3 秒成片；片内文字已中文化。

[下载中文纯成片](https://raw.gitcode.com/shansjl/CutVoke/blobs/a638300c241104d5129e17a47e9f96e161ef3365/examples/showcases/chase-the-light/videos/motorcycle-film_zh-CN.mp4) · [中文完整剪辑工程](examples/showcases/chase-the-light/projects/motorcycle-edit_zh-CN.cutvokepack) · [素材与中英文版本](examples/showcases/chase-the-light/README.zh-CN.md)

### 02 · 海岸快乐日记

**手持旅拍 · 42.5 秒 · 9:16 竖屏**

https://github.com/user-attachments/assets/1210c3ae-eb37-47db-b1c7-1598f4e7b136

[下载带声音的中文对比片](https://raw.gitcode.com/shansjl/CutVoke/blobs/1c1c7dd76d5260d6381b9d8156bb1f25bfff4f37/examples/showcases/travel-vlog/videos/travel-vlog-case_zh-CN.mp4) · [打开仓库视频页](examples/showcases/travel-vlog/videos/travel-vlog-case_zh-CN.mp4)

摆拍被海浪打断，摄影师先笑场，两个人留下快乐回忆。**看这些效果：** 分屏、彩色分层花字、曲线变速、遮罩、调色与声音衔接；音乐下保留环境声。

[下载中文纯成片](https://raw.gitcode.com/shansjl/CutVoke/blobs/69f31f72b3f052074ce0f762ab7754e923b2efa5/examples/showcases/travel-vlog/videos/travel-vlog-film_zh-CN.mp4) · [中文可编辑工程](examples/showcases/travel-vlog/projects/travel-vlog_zh-CN.cutvokepack) · [素材与中英文版本](examples/showcases/travel-vlog/README.zh-CN.md)

> 视频下载使用本仓库的 GitCode LFS 存储。全部时间线剪辑、合成、混音与 MP4 导出均由 CutVoke 完成。视频、原始素材和工程包使用 Git LFS。.lfsconfig 列出的较大演示视频、原始素材和工程包在克隆后仍是指针，运行 `git lfs pull --exclude=""` 才会下载。在 CutVoke 首页通过「解包打开」导入 `.cutvokepack`，即可继续编辑。

## 人机协同剪辑是如何工作的？

CutVoke 采用非破坏性、声明式的共享时间线架构，打通了桌面可视化界面、MCP 协议、命令行（CLI）与本地 HTTP API：

```
┌───────────────────────────┐         ┌───────────────────────────┐
│        人类创作者         │         │         AI Agent          │
│   (桌面端 / Web 可视化UI) │         │ (Claude / Cursor / Skill) │
└─────────────┬─────────────┘         └─────────────┬─────────────┘
              │  鼠标拖拽、按词剪辑、K关键帧与调色     │  MCP 工具 / CLI / HTTP API
              ▼                                     ▼
        ┌─────────────────────────────────────────────────┐
        │          共享的可编辑多轨时间线 (JSON)          │
        │     视频轨 · 音频轨 · 字幕轨 · 特效 · 关键帧    │
        └────────────────────────┬────────────────────────┘
                                 │
                                 ▼
        ┌─────────────────────────────────────────────────┐
        │           本地优先 FFmpeg 渲染管线              │
        │       导出高清 MP4/WebM 成片 + 可复用工程文件   │
        └─────────────────────────────────────────────────┘
```

Agent 持有编辑租约时，编辑器显示持有者和剩余时间。点击**接管编辑**可结束指定租约，并在刷新工程后继续手工编辑；已完成的修改会保留，携带旧租约的请求会被拒绝。 **查看本次租约的修改**会显示当前租约的最近 20 次已提交版本摘要，可在接管前检查。只包含版本化编辑，不含重命名、导出等操作；旧租约未记录起始边界时会明确提示，结束租约后不提供此视图。

### 你可以直接对 AI Agent 说的话（Prompt 示例）

将 CutVoke 接入 Claude Desktop、Cursor 或任意支持 MCP 的智能体后，你可以把繁琐的机械操作交给 AI，自己专注于审美把控：

> *“检查我当前的 CutVoke 时间线，标出超过 0.6 秒的低音量区间，先试听再确定哪些要删；给镜头切换加叠化，如果已配置本地语音模型，再生成中文字幕草稿。”*

> *“按照 `cutvoke-editor` 的纪录片剪辑规范，把 `./raw_clips` 里的素材配合 `bgm.mp3` 剪成一段 60 秒的高燃混剪，审阅关键渲染帧确认切镜自然，完成后我会在编辑器界面里微调标题动画。”*

单条字幕修改先用 `project_lookup(requireUnique=true)`：即使 `limit=1`，多匹配也会被拒绝。请用时间或明确选择的 ID 消歧，只有 `matchCount=1` 且目标符合意图时才修改。详见 [Agent 编辑指南](docs/user/external-agent-editing.md)。

## 核心功能亮点

### 剪辑武器库

手动剪辑不需要 AI。CutVoke 也能在同一条时间线上使用可选本地模型、接入外部 Agent、把外部渲染结果当镜头继续剪。

![CutVoke 剪辑武器库：原生时间线、合成和音频工具；需要可选模型、外部 Agent 或外部渲染器的能力另行标注](docs/images/readme/zh-CN/editing-toolkit.svg)

| 能力 | 能做什么 | 依赖 |
| :--- | :--- | :--- |
| 时间线、预览与交付 | 多轨修剪、拆分、变速、波纹删除、预合成、撤销/重做、视频导出和工程打包 | **原生，无需 AI** · [基础剪辑](docs/user/BASIC_EDITING.md) · [高级时间线](docs/user/ADVANCED_TIMELINE.md) |
| 视觉、动画与字幕 | 关键帧、转场、滤镜、贴纸、动态标题、蒙版、Alpha/Luma 轨道遮罩；手工字幕、样式与 SRT；轻量可编辑 3D 和简单 OBJ 网格 | **原生，无需 AI** · [合成](docs/user/COMPOSITING_WORKFLOW.md) · [轻量 3D](docs/user/LOCAL_3D_AND_MODELS.md) |
| 声音工作台与低音量检测 | 配音录制、混音和子总线、音量包络、背景音乐闪避、响度/节拍分析。FFmpeg 可按电平找低音量区间，只给候选，不会自动剪掉视频 | **原生 / 本地信号分析，无需 AI** · [音频工作台](docs/user/AUDIO_WORKBENCH.md) · [口播流程](docs/user/prompts-talking-head.zh-CN.md) |
| 语音转字幕、分轨与抠像 | 自动生成字幕草稿及时间；分离人声/伴奏或四轨；人物 / 点选物体抠像。已有逐词时间时，人工按词或句试听和剪辑不需要再次运行模型 | **可选本地模型** · [语音识别](docs/user/LOCAL_ASR.md) · [分离](docs/user/AUDIO_WORKBENCH.md#本地模型音源分离) · [抠像](docs/user/LOCAL_3D_AND_MODELS.md) |
| 理解内容后精简口播 | 判断哪个气口、口头禅、重复句该删，哪些停顿应保留；先审候选，CutVoke 再执行可撤销的时间线编辑 | **人工判断；AI 辅助时需外部 Agent** · [Agent 口播流程](docs/user/prompts-talking-head.zh-CN.md) |
| 外部 3D / 代码视频 | Blender、Unreal 或其他工具先渲染复杂镜头，再到 CutVoke 剪辑、合成和出片。符合桥接规格的素材可校验来源、按指定片段换版，不等于直接打开完整 3D 工程 | **渲染需外部工具，不需要 AI** · [外部素材桥](docs/user/generated-media.md) |

**举例：剪口播空口。** 按音量找出「这里很安静」不需要 AI；判断「这是多余的气口，还是保留会更自然」需要人或合适的外部 Agent 审听、看转录并复核。语音模型负责识别说了什么，CutVoke 负责把确认后的区间剪准。这不是软件内置的一键语义粗剪。

### 四种使用模式，按需组合
- **可视化桌面剪辑**：直接打开桌面应用拖拽素材、精修时间线，零代码门槛。
- **MCP / AI Agent 实时协作**：AI 可直接提交创作方案、读取时间线状态、审阅渲染帧证据并执行局部修补（参见 [Agent 技能说明](docs/user/agent-skill.zh-CN.md)）。
- **内置五大题材剪辑规范（`skills/cutvoke-editor/`）**：预置面向 **MV/音乐视觉**（[`music-video.md`](skills/cutvoke-editor/references/workflows/music-video.md)）、**纪录片/Vlog**（[`documentary.md`](skills/cutvoke-editor/references/workflows/documentary.md)）、**剧情叙事**（[`narrative.md`](skills/cutvoke-editor/references/workflows/narrative.md)）、**知识解说/教程**（[`explainer.md`](skills/cutvoke-editor/references/workflows/explainer.md)）与 **产品宣传片**（[`showcase.md`](skills/cutvoke-editor/references/workflows/showcase.md)）的专业 Agent 剪辑指南。
- **CLI、HTTP API 与代码视频自动化**：支持脚本化批量渲染视频、导入经过校验的外部代码生成视频素材，或集成进你自己的自动化媒体工作流。

代码视频交接前，请先[核对接收方应用版本](docs/user/installation.md)。工程包携带已引用素材经校验的源码 ZIP。`generated_source` 可查询、检查归档，并显式恢复到新目录，不执行源代码，也不认证艺术效果。缓存索引不随工程包迁移；保留完整工程目录才能保留索引。见[代码视频桥接与源码恢复示例](examples/generated-media/README.md)和[缓存渲染](docs/user/generated-render.md)。

## 快速开始

### 方式一：下载桌面免安装版（推荐普通创作者）

无需配置开发环境。Windows/Linux 使用 v0.3.7 Preview 1；Mac 使用 v0.3.6 Preview（临时签名，未公证）。下载对应架构的包，完整解压后运行：

| 操作系统 | 芯片架构 | 下载链接 |
| :--- | :--- | :--- |
| **Windows** | 64位 免安装便携版 (x64) | [`CutVoke-0.3.7-windows-x64-portable.zip`](https://github.com/frankShan001/CutVoke/releases/download/v0.3.7-preview.1/CutVoke-0.3.7-windows-x64-portable.zip) |
| **macOS** | Apple Silicon (arm64) | [`CutVoke-0.3.6-macos-arm64.zip`](https://github.com/frankShan001/CutVoke/releases/download/v0.3.6/CutVoke-0.3.6-macos-arm64.zip) |
| **macOS** | Intel 芯片 (x64) | [`CutVoke-0.3.6-macos-x64.zip`](https://github.com/frankShan001/CutVoke/releases/download/v0.3.6/CutVoke-0.3.6-macos-x64.zip) |
| **Linux** | 64位 (x64) | [`CutVoke-0.3.7-linux-x64.tar.gz`](https://github.com/frankShan001/CutVoke/releases/download/v0.3.7-preview.1/CutVoke-0.3.7-linux-x64.tar.gz) |

Windows/Linux v0.3.7 Preview 1：[SHA-256](https://github.com/frankShan001/CutVoke/releases/download/v0.3.7-preview.1/SHA256SUMS) · [构建记录](https://github.com/frankShan001/CutVoke/releases/download/v0.3.7-preview.1/BUILD-INFO.json)。macOS v0.3.6 Preview：[SHA-256](https://github.com/frankShan001/CutVoke/releases/download/v0.3.6/SHA256SUMS) · [构建记录](https://github.com/frankShan001/CutVoke/releases/download/v0.3.6/BUILD-INFO.json)。[所有版本](https://github.com/frankShan001/CutVoke/releases)。

> **提示**：桌面版已内置 FFmpeg 和 ffprobe，无需另行配置系统 FFmpeg。仅源码安装（方式三）需要将 [`ffmpeg` 与 `ffprobe`](https://ffmpeg.org/download.html) 配置到 `PATH`。各系统首次启动说明可参考 [预发布说明](docs/development/prerelease.md)。

### 方式二：接入 AI Agent（Claude Desktop / Cursor 等 MCP 客户端）

[在 TensorBlock MCP 索引中查看 CutVoke](https://www.tensorblock.co/mcp/servers/github-frankshan001-cutvoke-137b1b53)

可用 `preview_compare` 进行画面对比预演：传入 `projectId`、当前 `expectedRevision`、命令 `type`/`payload` 和 1–3 个秒数 `times`。工具从同一工程快照返回包含字幕的修改前/后 PNG，不提交编辑。时间点必须位于两侧时间线内；`imageIndex` 是对应图片块的零基索引（不计 JSON 文本块）。检查后再用最新版本提交。工具会生成本地预览缓存，但拒绝导出和音频处理等外部副作用命令。这是同一时间点对比，不是波纹剪辑后的源时间对齐。

异步导出返回 `jobId`；按 `export_job` 返回的 `pollAfterSeconds` 等待后再查询（queued/running 时当前为 1 秒）。提示为 null 表示任务已到终态，应停止轮询并查看结果或错误。始终设置有界超时。

1. 先启动一次桌面版。它会在数据目录写出 `profile/mcp-config.json`，其中包含内置引擎的绝对路径和你的工程库位置。把里面的 `cutvoke` 配置复制到 MCP 客户端（如 `claude_desktop_config.json` 或 `.cursor/mcp.json`），格式大致如下：

```json
{
  "mcpServers": {
    "cutvoke": {
      "command": "/path/to/CutVoke/resources/engine/cutvoke-engine",
      "args": ["mcp", "--data", "/path/to/CutVoke Data/data/projects.sqlite"],
      "env": { "CUTVOKE_HOME": "...", "CUTVOKE_FONT_CACHE": "...", "CUTVOKE_GPU_ACCELERATION": "1" }
    }
  }
}
```

请以你自己文件里的值为准。各客户端的具体步骤：[Claude Code](docs/integrations/claude-code.md) · [Codex](docs/integrations/codex.md) · [Cursor](docs/integrations/cursor.md)。*（如果是源码运行，也可以使用 `python -m cutvoke mcp --data <path>` 或 `cutvoke-mcp --data <path>`，见方式三。）*

2. 将仓库内置的 [**`cutvoke-editor` 技能包**](skills/cutvoke-editor/) 挂载给你的 Agent，让它立即掌握时间线操作规范、分题材节奏指南与特效目录。详细配置步骤请查阅 [中文 Agent 技能接入指南](docs/user/agent-skill.zh-CN.md)。

### 方式三：从源码启动（面向开发者与进阶玩家）

默认克隆开发中的 `main`。如需运行与下载包一致的源码，请在安装依赖前切换到相应标签：Windows/Linux 用 `git checkout v0.3.7-preview.1`；macOS 用 `git checkout v0.3.6`。不要假定经新版转换的工程仍能被旧版读取。

**前置环境**：Python `3.10+`、Node.js `20.19+`（20.x）或 `22.12+`（桌面打包要求 `22.12+`，CI 使用 `24`），且系统 `PATH` 中已配置好 `ffmpeg` 与 `ffprobe`。所需编解码器及各平台说明见 [安装与已验证环境](docs/user/installation.md)。

```bash
# 1. 克隆仓库
git clone https://github.com/frankShan001/CutVoke.git
cd CutVoke

# 2. 创建虚拟环境
python -m venv .venv
```

继续之前，请先激活虚拟环境：Linux/macOS 运行 `source .venv/bin/activate`，Windows PowerShell 运行 `.\.venv\Scripts\Activate.ps1`。然后执行：

```bash
python -m pip install -e .

# 3. 构建 Web 剪辑器并启动本地服务
cd apps/editor
npm ci
npm run build
cd ../..
cutvoke doctor --json
cutvoke serve
```

启动后在浏览器访问 `http://127.0.0.1:8787`。Windows 用户也可改用 `start-cutvoke.cmd --web` 启动浏览器工作流。该服务同时提供构建后的剪辑器和 API。`npm run dev` 只启动 Vite，不会启动 CutVoke 后端，因此不能单独作为安装后的运行流程。贡献者依赖和检查步骤见 [贡献说明](CONTRIBUTING.zh-CN.md)。

#### 内置命令行工具速查

| 命令 | 功能说明 |
| :--- | :--- |
| `cutvoke` | 主命令行入口，用于查看工程、脚本化剪辑与触发本地渲染 |
| `cutvoke-mcp` | 启动 CutVoke MCP Server 供 AI Agent 调用 |
| `cutvoke-person-model` | 下载并配置本地人物分割/抠像模型 |
| `cutvoke-resource-pack` | 校验、打包与签名可复用的特效与贴纸资源包 |

## MCP 工具

使用[桌面免安装版](#方式一下载桌面免安装版推荐普通创作者)时，先打开一次 CutVoke，再把生成的 `profile/mcp-config.json` 里的 `cutvoke` 配置复制到 MCP 客户端。桌面包已经内置引擎，上面的 Python 虚拟环境仅用于从源码启动。

- `editor_help`：查看剪辑流程，调用命令前核对其参数。
- `project_list`：按名称找到已有工程，和桌面编辑器操作同一条时间线。
- `preview_frames`：在改动或导出前查看素材或工程的真实 PNG 画面。

先用这三个工具确认工程和画面，不会改动时间线。完整流程见 [Agent 剪辑指南](docs/user/external-agent-editing.md)。

## 社区特效共建与开源贡献指南

CutVoke 的核心愿景之一，是打造一个**开放、透明、人人可复用的视频特效与创意素材生态**。在 CutVoke 中，转场、滤镜、动态标题和贴纸不再是加密封闭的二进制插件，而是存放在 [`effects/`](effects/) 与 [`resources/`](resources/) 下**可读、可参数化调节、可版本化管理的声明式配方（Recipes）**。

### 社区贡献者

感谢帮助 CutVoke 持续改进的社区伙伴。以下为项目历史中已合并到 `main` 的部分贡献，其中较新的改动可能尚未包含在最新公开下载的预览版中。

| 贡献者 | 实际贡献 |
| :--- | :--- |
| Harsh Raj Singhania（贡献时使用 HarshRajSinghania） | 为同文同时间字幕补充回归测试和 Agent 选择指引（[#48 合并提交](https://github.com/frankShan001/CutVoke/commit/9f9ce3145305c8fa21ab921c3ebb878497279044)），已包含在 v0.3.7-preview.1 源码标签中。 |
| <img src="https://avatars.githubusercontent.com/u/6146503?v=4" alt="" width="36" height="36" /> [@wilsonccccc](https://github.com/wilsonccccc) | 完善中英文 MCP 接入说明和发现入口（[#250](https://github.com/frankShan001/CutVoke/pull/250)）。 |
| <img src="https://avatars.githubusercontent.com/u/170504762?v=4" alt="" width="36" height="36" /> [@lawnguyenit](https://github.com/lawnguyenit) | 修复受影响的新版 FFmpeg 中标题颜色渲染偏差（[#294](https://github.com/frankShan001/CutVoke/pull/294)）。 |
| <img src="https://avatars.githubusercontent.com/u/309770634?v=4" alt="" width="36" height="36" /> [@langrenlibai](https://github.com/langrenlibai) | 保留缩放预览中的运动路径和位置绑定（[#307](https://github.com/frankShan001/CutVoke/pull/307)）。 |

同样感谢社区的实际测试与可复现的问题反馈，包括 Dev.to 读者 demovexa 提出的[同文同时间字幕场景（#46）](https://github.com/frankShan001/CutVoke/issues/46)、lawnguyenit 的 [Windows NVENC 问题报告（#293）](https://github.com/frankShan001/CutVoke/issues/293)，以及 komako-workshop 的[外部实测评估](https://github.com/frankShan001/CutVoke/issues/240)。反馈与已合并修复分别记录。

欢迎贡献代码、文档、翻译、可复用特效、测试和可落地的问题反馈。详见[贡献指南](CONTRIBUTING.zh-CN.md)及[项目贡献历史](https://github.com/frankShan001/CutVoke/graphs/contributors)。

### 边剪辑边保存特效预设

接入 AI 编辑器后，可以把受支持的画面处理或动效保存为可复用的特效模块，无需搭建开发环境。[创作者指南](docs/user/effect-contributing.zh-CN.md#边剪辑边创作无需开发环境)介绍如何在其他片段中复用，或导出只含设置的 ZIP。ZIP 只保存在本地，不含工程素材和正文；是否公开投稿由你另行决定。新增特效算法请走下方的开发者流程。

### 特别征集：欢迎贡献可复用的视觉特效！

- **创意转场（`effects/transitions/`）**：擦除、推拉缩放、甩镜（Whip Pan）、故障风切镜（Glitch）、漏光或胶片灼烧转场。
- **电影级特效与调色（`docs/cinematic-vfx.md`）**：风格化调色预设、复古 CRT/VHS 质感、程序化噪波或氛围光效配方。
- **动态标题与资源包（`docs/title-motion.md`、`resources/source/`）**：参数化花字动画模板、原创贴纸图集与遮罩纹理。

### 用 AI 编程助手制作第一个社区转场

Fork 并克隆仓库后，可以把下面的提示词发给 Claude Code、Cursor 或 Codex。可运行的[「柔和揭幕」示例](effects/transitions/cutvoke.transition.community.soft-reveal/README.md)演示了如何用清单配置已有的渲染算法。

```text
请先读 CONTRIBUTING.zh-CN.md 和 effects/README.md，参考 effects/transitions/ 中的「柔和揭幕」示例。

用现有渲染算法做一个社区转场：[描述你想要的转场]。
用带贡献者标识的唯一 ID，在 effects/transitions/<ID>/ 中添加清单、说明、许可证，以及用合成素材制作的预览。不要修改内置预设库。
运行 python tools/verify/validate_effect_contributions.py 和 python -m pytest -q tests/integration/test_effect_contributions.py。
运行 python skills/cutvoke-editor/scripts/demo.py --output .artifacts/first-community-transition --effects-dir effects/transitions --effect-id <ID>，把 <ID> 换成新转场的 ID，并使用尚未用过的输出目录。演示会读取所选转场的默认时长。用 --transition-seconds 0.25 测试该转场支持的指定时长，例如快速甩动的默认 0.25 秒。检查渲染预览和完整导出中的转场。
给我看运行结果、已知限制和 PR 说明草稿。不要使用私人素材，也不要自动提交 PR。
如果现有算法无法实现，请先说明需要修改哪些核心渲染代码，以及如何测试。
```

习惯手动开发？请直接查阅 [**中文贡献指南 (`CONTRIBUTING.zh-CN.md`)**](CONTRIBUTING.zh-CN.md)。

## 项目架构概览

```text
CutVoke/
├── apps/
│   ├── editor/                # 基于 React 19 + TypeScript + Vite 的可视化剪辑前端
│   └── desktop/               # 跨平台桌面端打包与本地启动运行环境
├── src/cutvoke/               # Python 核心剪辑引擎、CLI 与 MCP Server
│   ├── assets/ & catalogs/    # 媒体素材解析与特效/转场目录服务
│   ├── domain/                # 时间线、轨道、片段与关键帧核心领域模型
│   ├── editing/               # 非破坏性剪切、文本剪辑、图层叠加与合成算法
│   ├── interfaces/            # MCP Server、HTTP API 与 CLI 命令行入口
│   ├── rendering/             # FFmpeg 滤镜图、3D/OpenGL 与后台渲染 Worker
│   └── storage/               # 独立工程隔离、缓存与资源包签名校验
├── effects/                   # 可复用的声明式转场与视觉特效配方 (VFX Recipes)
├── resources/                 # 品牌视觉、贴纸图集 (Sticker Atlases) 与氛围纹理素材
├── skills/cutvoke-editor/     # 预置 AI Agent 剪辑技能包、五大题材指南与示范脚本
├── examples/                  # 展映级案例工程、创意工作流与生成式媒体 Demo
└── docs/                      # 用户手册、特效指南、版本发布说明与架构文档
```

## 常见问题

### 能用 Claude Code 剪视频吗？
可以。CutVoke 自带本地 stdio MCP 服务器。先启动一次桌面版，把 `profile/mcp-config.json` 里的 `cutvoke` 配置加到 Claude Code（[接入说明](docs/integrations/claude-code.md)），然后直接用自然语言提需求，比如"加字幕、把停顿收紧、再出一个 9:16 竖版"。Agent 改的是真实的工程时间线，你可以在 CutVoke 剪辑界面里打开继续调整。

### 有没有开源的视频剪辑 MCP 服务器？
CutVoke 就是一个：MIT 协议的视频剪辑软件，MCP 服务器向任何 MCP 客户端（Claude Code、Codex、Cursor、Claude Desktop 等）提供工程、时间线、字幕、预览和导出等工具，另外还有命令行和本地 HTTP API。详见 [Local Delivery MCP](docs/user/LOCAL_DELIVERY_MCP.md)。

### Codex 或 Cursor 能剪视频吗？
可以，走同一个 MCP 服务器。接入步骤：[Codex](docs/integrations/codex.md) · [Cursor](docs/integrations/cursor.md)。再加载内置的 [`cutvoke-editor` Skill](skills/cutvoke-editor/)，Agent 就能理解时间线结构，并参考音乐视频、纪录片/Vlog、剧情短片、讲解教程、产品展示等剪辑流程。

### AI 剪得不好怎么办？
直接手动改。Agent 的修改和你的手动修改在同一条非破坏性时间线上，不用重新写提示词，在可视化界面里拖片段、调字幕时间、改关键帧就行。Agent 持有编辑租约时界面会显示，点"接管编辑"即可收回控制权。Agent 也可以先用 `preview_compare` 对比修改前后的画面，确认后再提交。

### CutVoke 能离线用吗？
剪辑、预览和 FFmpeg 导出都在本机完成，本地剪辑不需要账号，桌面版已内置 FFmpeg。你接入的 AI Agent（Claude Code、Codex 等）可能是云服务，有各自的账号、费用和数据政策。可选的本地语音识别字幕基于 faster-whisper，模型下载一次后可离线使用（[本地自动字幕](docs/user/LOCAL_ASR.md)）。

### CutVoke 免费吗？
源码采用 MIT 协议，桌面版不需要账号或订阅。桌面安装包里还包含遵循各自协议的第三方组件（例如 GPLv3 的 FFmpeg）。你接入的 AI 服务由该服务自己计费，与 CutVoke 无关。

### 和剪映 / CapCut、达芬奇（DaVinci Resolve）有什么区别？
剪映和达芬奇是成熟的手动剪辑软件，模板和特效库都很丰富。CutVoke 是一个更年轻的开源预览版，核心是让 AI Agent 和人在同一条可编辑时间线上协作：适合让 Agent 先做粗剪、字幕或多版本，你再逐个片段把关。简单的单层时间线可以导出/导入 FCPXML 1.10、OpenTimelineIO 和 CMX 3600 EDL（特效、关键帧和字幕不会带过去）。

### 和 AI 视频生成工具、FFmpeg 类 MCP 工具有什么不同？
AI 视频生成工具给你的是成品 MP4；FFmpeg 类 MCP 工具对文件执行一次性命令。CutVoke 保留完整的多轨工程（片段、字幕、特效、关键帧），Agent 和你都能接着改，最后在本地用 FFmpeg 渲染。

### 能自动生成字幕吗？
可以，需要安装可选的本地语音识别组件（faster-whisper）。识别结果先作为草稿供你校对，确认后成为可编辑的字幕轨：可以改样式、按字词或句子剪辑、导出 SRT，或在导出 MP4 时烧录进画面。详见[本地自动字幕](docs/user/LOCAL_ASR.md)。

### 支持哪些系统？
Windows x64（免安装版）、macOS（Apple 芯片和 Intel）、Linux x64。目前是预览版；macOS 安装包为临时签名，未经苹果公证。限制说明见[最新发布](https://github.com/frankShan001/CutVoke/releases)。

## 文档导航中心

| 模块分类 | 精选文档链接 |
| :--- | :--- |
| **剪辑与时间线进阶** | [基础剪辑指南](docs/user/BASIC_EDITING.md) · [重度剪辑工作流](docs/user/HEAVY_EDITING.md) · [高级时间线操作](docs/user/ADVANCED_TIMELINE.md) · [全流程生产工作流](docs/production-workflow.md) |
| **特效、动画与 3D** | [电影级特效 (Cinematic VFX)](docs/cinematic-vfx.md) · [动态遮罩 (Moving Masks)](docs/moving-masks.md) · [标题动画 (Title Motion)](docs/title-motion.md) · [动画工作流](docs/user/ANIMATION_WORKFLOW.md) · [合成工作流](docs/user/COMPOSITING_WORKFLOW.md) · [本地 3D 与人像模型](docs/user/LOCAL_3D_AND_MODELS.md) |
| **音频与离线字幕** | [音频工作台](docs/user/AUDIO_WORKBENCH.md) · [本地离线语音识别 (Local ASR)](docs/user/LOCAL_ASR.md) |
| **AI Agent 与 MCP** | [中文 Agent 技能接入指南](docs/user/agent-skill.zh-CN.md) · [MCP 本地交付说明](docs/user/LOCAL_DELIVERY_MCP.md) · [CutVoke Editor 技能目录](skills/cutvoke-editor/) |
| **版本记录与二次开发** | [v0.3.6 发布说明](https://github.com/frankShan001/CutVoke/releases/tag/v0.3.6) · [v0.3.5 发布说明](docs/development/release-notes-v0.3.5.md) · [工程目录结构](docs/development/project-layout.md) · [渲染性能优化](docs/development/render-performance.md) |

## 开源协议与安全说明

- **开源协议**：本项目基于 [**MIT License**](LICENSE) 开源发布。
- **安全反馈**：如发现安全问题，请参考 [`SECURITY.md`](SECURITY.md) 进行报告。
- **版本更新记录**：查看 [`CHANGELOG.md`](CHANGELOG.md) 及 [`docs/development/`](docs/development/) 了解各版本完整更新详情。
