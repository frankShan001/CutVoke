# 更新记录

## 未发布

## 0.3.7 正式版

[下载正式版](https://github.com/frankShan001/CutVoke/releases/tag/v0.3.7) · [源码 `556985cc`](https://github.com/frankShan001/CutVoke/commit/556985cc427114691677b953ec1adad0d30a4cdc) · [SHA256SUMS](https://github.com/frankShan001/CutVoke/releases/download/v0.3.7/SHA256SUMS) · [构建及验收记录](https://github.com/frankShan001/CutVoke/releases/download/v0.3.7/BUILD-INFO.json)

四个桌面包使用同一份源码。Windows x64 便携包和 Linux x64 包未签名。Apple 芯片和 Intel 版 macOS 应用均经 Developer ID 签名和 Apple 公证。托管 Mac 上的导入、预览、导出、MCP、模拟下载隔离后的 Finder 首启和移动后重开均通过。移动后，macOS 的应用转移机制可能让 MCP 使用临时路径。自动路径检查未通过，Apple 芯片版手动指定安装目录后连接成功。Intel 版复测时系统解压超时，未验证此手动配置。正式版与 Preview 1 的内部版本号同为 `0.3.7`，请核对下载文件的校验值。

**v0.3.7 工程兼容性**

v0.3.7 新导出的 `.cvkpkg` 均为格式 5，v0.3.6 最高支持格式 4。升级前备份数据，转换旧包时保留原件。详见[安装与交接说明](docs/user/installation.md)。

以下为[相对 v0.3.7 Preview 1 的主要改进](https://github.com/frankShan001/CutVoke/compare/v0.3.7-preview.1...v0.3.7)。

### 编辑与人机协作

- Agent 持有编辑租约时，可分别审阅受影响的画面、声音区间并回放；不改变项目、不批量撤销，无法完整判断时明确提示部分覆盖或未知（[#220](https://github.com/frankShan001/CutVoke/pull/220)）。
- 字幕草稿遇到协作修订冲突时不再自动覆盖另一方的同一字幕；保留当前会话内待恢复的草稿，并修复中文等输入法组词期间误触保存快捷键（[#283](https://github.com/frankShan001/CutVoke/pull/283)、[#305](https://github.com/frankShan001/CutVoke/pull/305)）。
- 暂停时可在 Viewer 试用黑白效果，确认后才作为普通可撤销效果应用；移动音频片段后，可在新的时间轴位置重新标记节拍，原有标记保持不动（[#249](https://github.com/frankShan001/CutVoke/pull/249)、[#258](https://github.com/frankShan001/CutVoke/pull/258)）。
- 修复重新打开当前工程目录或通过路径查看正在编辑的工程时，桌面端读到过期工程状态的问题（[#252](https://github.com/frankShan001/CutVoke/pull/252)、[#257](https://github.com/frankShan001/CutVoke/pull/257)）。

### 预览、动效与字幕

- 编辑多行字幕时，画布预览按设置的行距排版（[#323](https://github.com/frankShan001/CutVoke/pull/323)）。
- 保留等比例画布缩放时的标题字号比例及低分辨率预览中的运动路径、位置绑定；修复特定非整数帧率、窗口接缝、硬切、程序化效果以及静态和动态标题的帧边界错误（[#243](https://github.com/frankShan001/CutVoke/pull/243)、[#255](https://github.com/frankShan001/CutVoke/pull/255)、[#279](https://github.com/frankShan001/CutVoke/pull/279)、[#307](https://github.com/frankShan001/CutVoke/pull/307)、[#314](https://github.com/frankShan001/CutVoke/pull/314)、[#315](https://github.com/frankShan001/CutVoke/pull/315)、[#318](https://github.com/frankShan001/CutVoke/pull/318)）。ASS 的逐帧标题时间修正在低于 100fps 时适用，不宣称更高帧率具有逐帧精度。
- 增加针对普通空间运动路径标题及指定保持区间的只读 MCP/HTTP 风险帧建议 `review_title_path_samples`，返回与当前修订绑定的实际预览请求；依据指定帧区间内已设定的水平锚点极值挑选，不替代实际画面和艺术质量验收（[#313](https://github.com/frankShan001/CutVoke/pull/313)）。
- 修复带自定义行距字幕的跨行词高亮、逐字显现，以及独立 SRT/WebVTT 导出因空行丢失后续文字的问题。新版 FFmpeg 中受影响的 ASS 标题颜色偏差也得到修正（[#203](https://github.com/frankShan001/CutVoke/pull/203)、[#204](https://github.com/frankShan001/CutVoke/pull/204)、[#294](https://github.com/frankShan001/CutVoke/pull/294)）。
- 改善冷片段定位、原生音画启动及播放窗口切换时的画面和时钟一致性；补齐固定多机位音轨、音频闪避释放历史及局部效果预览的回归（[#253](https://github.com/frankShan001/CutVoke/pull/253)、[#269](https://github.com/frankShan001/CutVoke/pull/269)、[#270](https://github.com/frankShan001/CutVoke/pull/270)、[#271](https://github.com/frankShan001/CutVoke/pull/271)、[#278](https://github.com/frankShan001/CutVoke/pull/278)、[#286](https://github.com/frankShan001/CutVoke/pull/286)、[#287](https://github.com/frankShan001/CutVoke/pull/287)、[#304](https://github.com/frankShan001/CutVoke/pull/304)）。不等于所有间歇性试听问题均已解决。

### 导出安全、性能与音频分析

- 防止导出 MP4、独立音频、静帧或封面覆盖当前工程明确引用的素材与效果文件；加强不覆盖发布保护、缓存回执与成品一致性校验，并隔离不同输出的临时文件。普通允许覆盖的输出工作流保留（[#217](https://github.com/frankShan001/CutVoke/pull/217)、[#274](https://github.com/frankShan001/CutVoke/pull/274)、[#275](https://github.com/frankShan001/CutVoke/pull/275)、[#301](https://github.com/frankShan001/CutVoke/pull/301)、[#306](https://github.com/frankShan001/CutVoke/pull/306)、[#310](https://github.com/frankShan001/CutVoke/pull/310)、[#311](https://github.com/frankShan001/CutVoke/pull/311)）。这不代表跨工程所有素材或任意文件都已受保护。
- 引擎重启能识别符合条件的中断导出，重试采用不覆盖的版本化路径；取消时可回收受控实验中的无响应 FFmpeg 进程，保留已有成品（[#211](https://github.com/frankShan001/CutVoke/pull/211)、[#212](https://github.com/frankShan001/CutVoke/pull/212)、[#215](https://github.com/frankShan001/CutVoke/pull/215)、[#216](https://github.com/frankShan001/CutVoke/pull/216)、[#289](https://github.com/frankShan001/CutVoke/pull/289)）。
- 针对符合条件的转场、重复解码和明确静音音轨优化导出资源开销，并修复密集关键帧表达式超过 FFmpeg 解析能力的问题。性能收益取决于工程内容，不作固定倍率承诺（[#242](https://github.com/frankShan001/CutVoke/pull/242)、[#244](https://github.com/frankShan001/CutVoke/pull/244)、[#256](https://github.com/frankShan001/CutVoke/pull/256)、[#303](https://github.com/frankShan001/CutVoke/pull/303)、[#309](https://github.com/frankShan001/CutVoke/pull/309)）。
- Windows 便携包构建启用可选 NVENC 编码，实际设备、驱动不支持时保留 CPU 路径；导出完成显示实际最终编码器，质量设置增加 CPU/GPU 取舍说明。支持 NVENC 并不意味着整个剪辑渲染链路均在 GPU 完成（[#295](https://github.com/frankShan001/CutVoke/pull/295)、[#296](https://github.com/frankShan001/CutVoke/pull/296)、[#300](https://github.com/frankShan001/CutVoke/pull/300)）。
- 音频分析明确使用第一条音轨，拒绝无音轨、损坏、空或解码不完整的音频，避免把静音抵消的数值残差误判为节拍；BPM 与节拍仍是分析候选，不等同于完整的乐器起音统计或小节识别（[#316](https://github.com/frankShan001/CutVoke/pull/316)）。

### 开发与交付边界

- 源码运行环境扩展了符合条件的透明静帧 PNG 导出窗口复用，并加强运行时代码版本、缓存文件身份与并发操作保护；冻结安装包仍禁用该恢复复用，不能宣称已实现安装包断点续渲（[#299](https://github.com/frankShan001/CutVoke/pull/299)、[#312](https://github.com/frankShan001/CutVoke/pull/312)、[#32](https://github.com/frankShan001/CutVoke/issues/32)）。
- 更新社区转场演示以采用所选清单的默认时长、完善 MCP 快速入门、源码依赖和桌面构建，及跨公开预览版的可编辑工程交接说明（[#207](https://github.com/frankShan001/CutVoke/pull/207)、[#236](https://github.com/frankShan001/CutVoke/pull/236)、[#241](https://github.com/frankShan001/CutVoke/pull/241)、[#267](https://github.com/frankShan001/CutVoke/pull/267)、[#268](https://github.com/frankShan001/CutVoke/pull/268)、[#284](https://github.com/frankShan001/CutVoke/pull/284)）。
- 原始外部标题偏移案例 [#240](https://github.com/frankShan001/CutVoke/issues/240) 仍缺少原始工程，已有的合成测试仅覆盖受控场景。

### 社区贡献与致谢

- [@wilsonccccc](https://github.com/wilsonccccc)：完善中英文 MCP 接入信息与发现链接（[#250](https://github.com/frankShan001/CutVoke/pull/250)）。
- [@lawnguyenit](https://github.com/lawnguyenit)：修复受影响的新版 FFmpeg 标题色彩（[#294](https://github.com/frankShan001/CutVoke/pull/294)）；另感谢其 Windows 便携版 NVENC 问题报告（[#293](https://github.com/frankShan001/CutVoke/issues/293)，后续维护者改进见 #295、#296、#300）。
- [@langrenlibai](https://github.com/langrenlibai)：保留缩放预览中的运动路径和位置绑定（[#307](https://github.com/frankShan001/CutVoke/pull/307)）。
- 感谢外部实测者 komako-workshop 的低内存竖屏导出反馈（[#239](https://github.com/frankShan001/CutVoke/issues/239)，相关合成样例和取消机制改进见 #244、#289）及标题审阅反馈（[#240](https://github.com/frankShan001/CutVoke/issues/240)）。原始低内存工程未重新取得和复测，不将相关改进描述为原工程验收。

更多历史贡献见 [Community Contributors](README.md#community-contributors) 和[社区贡献者](README.zh-CN.md#社区贡献者)。

## 0.3.5 — 2026-11-08 (预发布)

- 增加按句/词定位与试听、删除影响预览和一次撤销的文本剪辑；隔离过期的预览与工程响应，修复试听终点、键盘定位和音频时钟竞争。
- 增加有界的创作方案、证据审阅与局部修补工作流，提供按需配方目录和真实 MCP 示例；工具契约不代替画面、听觉或艺术质量验收。
- 媒体工具损坏时仍可发现工程并获取明确错误；支持恢复可用的 FFmpeg/ffprobe 路径，保留真实 Windows 可执行文件回归。
- 统一 worker 包的运行时代码范围，排除仅源码工作区存在的资源生成脚本，使直接构建和源码包重建保留相同 worker 字节及目录哈希。
- 补齐启动与透明切镜的边界处理：截断 WAV 或图像解码 EOF 回退到媒体探测；透明轨道的偏移与半开区间统一到工程帧时钟，避免单帧片段在 24/30/60 fps 和 30000/1001 fps 下丢失或残留，并修复非整数帧率的预览窗口起点舍入。更新预览缓存版本，增加截断输出、中断重试、缓存写入失败和已删除目标的故障注入测试。
- 修复上层视频轨切到透明素材后仍残留前一片段画面的问题，按原生片段时间区间控制同轨合成并更新预览缓存版本；补齐逐帧切镜、间隙、轨尾与样片残留区域检查。
- 缩短 MCP 与素材库的冷启动：内置 PCM WAV 和静态背景优先直接读取元数据，减少握手前逐文件启动媒体探测进程的开销；背景复用同次验证的资源清单。保留内容哈希、不可变安装、元数据刷新和不支持格式的探测回退，不放宽健康检查期限。
- 增加参数化外部渲染请求、绝对帧窗口和工程内已验证素材缓存：输出存在前校验有界参数及素材绑定，复用相同或覆盖窗口，登记外部结果并保留请求源码；发现相同请求输出冲突即停止复用，索引淘汰不删素材。提供局部重渲、原生分割/替换/撤销、真实帧与耗时基准示例；仍不执行任意代码，不提供参数 GUI 或隔离运行时。
- 增加外部代码视频素材的静态清单校验与导入，核对源码/输出哈希、实际帧时钟及色彩规格，保存独立源码 ZIP，复用原生素材插入、局部替换和撤销。提供原创离线 MCP 示例；不执行任意代码，源码 ZIP 尚未纳入工程包，技术校验不代表视听质量验收。

## 0.3.4 — 2026-10-27 (预发布)

- 将 AI 剪辑指引整理为统一原则、五类按需工作流和项目方案；加入动态样片对照、表达验收及局部修改/大素材量提效规则。MCP `editor_help(topic="creative", guide=...)` 与文档资源按需读取同一份 Skill 正文，随安装包分发。研究来源和边界见 [AI 剪辑调研](docs/research/AI_EDITING_WORKFLOWS_2026-10-28.md)。
- 修复分段导出中 RGB 光效、转场与普通素材采用不同隐式色彩转换引起的亮度/色调闪跳；统一窗口的 4:4:4 工作格式、矩阵和范围，最终拼接后再执行输出转换。
- 对齐分段原点与补黑拼接的帧时钟，增加跨窗口关键帧、非整数帧率、透明输出及真实切镜回归；导出在发布前独立对照接缝帧，异常时保留原成片。
- 修复 44.1 kHz 音频在 48 kHz 工程内使用样本延迟前未重采样的问题，并使旧渲染预览缓存自动重建。
- 新工程默认使用独立目录，统一管理工程数据库、素材、缓存、导出和备份，并补齐迁移、移动重开及工程素材 ID 的共享解析。
- 修复完整母带与分窗口画面导出的音频时序，增加交付音轨检查、明确 SDR 色彩标签，以及光效跟踪/遮挡、亮度转场控制和精确效果实例操作。
- 增加快速应用、时间线筛选、保持插值、批量缓动、标量速度观察图和 U/UU 当前片段属性总览。
- 增加调整层、效果透明度/局部混合、可选择的 Alpha/Luma 轨道遮罩及循环引用检查。
- 增加共享预合成、实例参数覆盖、局部时间编辑窗口、依赖查看和带引用重映射的序列复制。
- 增加二维空间贝塞尔、弧长分配时间、独立时间缓动及有界的声明式参数绑定。
- 增加确定性分形噪声、湍流置换、波浪扭曲、带修剪/重复器的矢量路径、三维平面摄像机和光流辅助轮廓蒙版。
- 增加实际效果区间计时、缓存反馈、自定义工作区和可取消的空闲预览预算。
- 修复透明素材位移图的 Alpha 处理、实例覆盖被母版控制器覆盖，以及窄屏隐藏辅助标签造成的横向溢出。
- 增加本机网格、材质、摄像机、点光源及逐像素深度遮挡，提供 OpenGL 加速、软件回退、透明深度剥离和可撤销的 OBJ 导入。
- 开放可选本地抠像模型的 MCP 状态、生成、取消和应用工具，统一人工与 Agent 作业状态，要求 AI 自行声明实际图片输入能力。
- 打通 Windows x64 可选模型的一键安装、设备与空间检查、用户确认、共享安装任务、取消续传和离线包；固定国内/海外制品与 SHA-256，基础安装包不含模型或 PyTorch。其他平台尚未验收的一键安装方案会明确返回不支持。
- 增加界面到外部 AI 的持久协助请求、视觉能力登记、有界等待和认领/续期；空闲 AI 客户端仍需专门的唤醒集成。操作和能力边界见 [本机三维与模型](docs/user/LOCAL_3D_AND_MODELS.md)及[合成工作流](docs/user/COMPOSITING_WORKFLOW.md)。
- 修复工程素材身份、原始名称迁移与筛选、效果文件归属和 GUI/MCP 目录共享，保留工程间素材隔离。
- 修复 Alpha 精度、分段颜色连续性、FFmpeg 末帧时钟与压缩音频尾部；交互音频跟随音频设备时钟，减少负载下反复跳转。
- 修复预设目录延迟造成的错误预览回退、目录和历史导出响应覆盖手填路径、过期预览版本冲突覆盖编辑反馈。
- 恢复发布工具的 Python 3.10 兼容性；macOS Intel 从校验固定源码构建缺失的依赖 wheel，保留锁定版本和来源校验。
- 发布草稿按 release ID 处理，保留同一 main 源提交、四平台成品及公开下载哈希门禁；旧恢复工具仅允许只读审计。
- 四平台下载、更新方式、签名状态及未测边界见 [v0.3.4 发布说明](docs/development/release-notes-v0.3.4.md)。

## 0.3.3 — 2026-10-26 (预发布)

- 改善交互预览、持续播放及默认 GPU 加速设置，完善编辑、资源与效果流程。
- 修复菜单遮挡、待保存效果与关键帧选择、蒙版手势竞态，以及德语工具栏和隐藏输入框定位问题。
- 修复 Windows 深目录资源安装的临时文件命名、不可变资源登记和并发发布，保留明确的失败诊断。
- 修复 FFmpeg 转场末尾时钟造成的画面冻结，以及实时音量保存打断完整预览的问题。
- 补齐严格像素、延迟响应、资源哈希与四平台成品回归；拆分并约束浏览器 CI 安装阶段。
- 四平台下载、签名状态、更新方式和未测边界见 [v0.3.3 发布说明](docs/development/release-notes-v0.3.3.md)。

## 0.3.2 — 2026-10-22 (预发布)

- 重建四平台桌面包，修复 Python 3.13/NumPy 锁定依赖及目录迁移后的打包路径。
- 修复渲染兼容、透明度转换、预设来源文字及时间线拖拽坐标；保留严格回归断言。
- 新增同提交 CI、原生包验收、来源与附件哈希发布门禁，保留所有旧版本。
- 本轮其余功能及限制见 [v0.3.2 发布说明](docs/development/release-notes-v0.3.2.md)。

## 未发布 — 仓库与兼容性修复

- 增加真正的 Windows x64 免安装便携 ZIP，内含冻结后端、已构建前端、FFmpeg/ffprobe、字体、许可与对应源码；基础剪辑无需 Python/Node/系统 FFmpeg。
- Windows runner 已实际启动解压后的程序并完成导入、MCP、预览、导出解码、重启、关闭与只读工程保护；数据和主要缓存保存在 exe 旁，候选下载及准确哈希见双语 README。
- 统一 MCP 与 Web 素材导入路径，兼容旧导入并保留工程引用；人工编辑器可继续预览、编辑和导出。
- 修复 FFmpeg 7.1 时间戳处理后的无效帧率，以及动画、倒放、窗口拼接和补帧所依赖的时钟元数据。
- 隔离测试的媒体/缓存目录，支持注入 MCP 媒体目录，持久 HTTP 接口从数据库推导媒体位置。
- 关闭后台预览、缩略图、波形和音频导出进程的标准输入，避免 FFmpeg 抢读 MCP 请求导致协议错误。
- 补齐双语贡献/安装排障入口、安全报告说明和带验收标准的社区任务。
- 对齐既有 0.3.1 包版本，补全源码包、候选包校验与校验和生成路径；未创建正式 Release。

## 0.3.1 — 2026-10-05

### 桌面与播放

- 增加 Windows 桌面客户端和本地安装包构建入口，客户端管理自己的编辑服务。
- 打开工程时显示准备进度，准备好连续预览后进入编辑器。
- 增加持久磁盘缓存、容量设置与目录选择，复用已访问的片段和工程预览。
- 改善快速拖动、过期请求处理、视频片段交接和 Windows 播放掉帧。
- 限制渲染并发和大工程窗口大小，减少编辑与预览的内存压力。

### 外部智能体接入

- MCP 自带初始化入门说明、`editor_help`、操作范例及标准文档资源。
- 支持查询每个编辑命令的 payload JSON Schema，以及具体效果的参数 schema。
- 补充工程查找/复制、素材导入/探测、真实画面检查、预览任务、异步导出、事件查询和工程打包工具。
- 错误返回恢复建议；异步导出回执提供提交时冻结的工程版本。
- 继续由外部智能体负责理解需求和规划；编辑器执行可撤销的结构化操作。

### 编辑与资源

- 增加可编辑文字轨、字幕样式与动画、关键帧、片段关联和素材替换。
- 补充变速曲线、保留音高、慢动作补帧及音频处理操作。
- 扩展效果、转场、滤镜、人物效果与贴纸预设，并提供实际预览资源。
- 支持资源包管理、素材与 LUT 就绪检查，以及可选本地语音识别和人物抠像组件。

### 开发与交付

- 补充共享编辑、缓存、MCP、真实渲染和浏览器编辑流程的回归覆盖。
- CI 安装测试依赖后执行检查，构建 Web 编辑器和 Python wheel。
- Windows 安装包仍使用本地构建方式，未配置发行签名；语音识别和人物模型运行环境需单独准备。
