# Candidate packaging / 预发布准备

The [v0.3.7 release](https://github.com/frankShan001/CutVoke/releases/tag/v0.3.7) contains four desktop builds from [`556985cc`](https://github.com/frankShan001/CutVoke/commit/556985cc427114691677b953ec1adad0d30a4cdc). The Windows and Linux archives are unsigned. The Apple Silicon and Intel apps are Developer ID signed and notarized. See the [installation guide](../user/installation.md), [SHA256SUMS](https://github.com/frankShan001/CutVoke/releases/download/v0.3.7/SHA256SUMS) and [BUILD-INFO.json](https://github.com/frankShan001/CutVoke/releases/download/v0.3.7/BUILD-INFO.json). Preview 1 uses the same internal version. Match the exact source commit and archive hashes.

The [legacy verified release workflow](../../.github/workflows/release.yml) handles prereleases for the listed tags v0.3.4–v0.3.6 only. Pushing v0.3.7 does not trigger it. The [macOS acceptance workflow](../../.github/workflows/macos-notarized-archive-acceptance.yml) tests signed archives separately from the initial builds.

Historically, the four original desktop archives were published in [v0.3.1](https://github.com/frankShan001/CutVoke/releases/tag/v0.3.1), with a freshly computed [SHA256SUMS](https://github.com/frankShan001/CutVoke/releases/download/v0.3.1/SHA256SUMS). The fixed, manual-only [staging workflow](../../.github/workflows/release-v0.3.1.yml) verifies every archive before uploading to the task-owned draft. Only its staging job has `actions: read` and `contents: write`; repository default permissions remain read-only. It does not execute artifact contents or rebuild products. Final publication uses the maintainer's existing local login.

## Source and wheel candidate

From an activated development environment with the Web editor already built:

```bash
python -m pip install build
python tools/build/prepare_candidate.py --output dist/candidate-local
python tools/verify/verify_distribution.py dist/candidate-local
```

Use a new output directory for each attempt. The script produces one `.tar.gz` source archive, one `py3-none-any.whl`, `VERIFICATION.json`, `BUILD-INFO.json`, `RELEASE_NOTES.md` copied from the public `CHANGELOG.md`, and `SHA256SUMS`. The source includes the Web source/built editor, contribution/security docs, examples, AI Skill and build/verification tools. Private development archives are excluded. The wheel includes the built editor and runtime resources. Python, cryptography/fontTools and a compatible system FFmpeg/ffprobe remain required. The wheel tag alone is not proof of Windows/macOS acceptance.

`BUILD-INFO.json` records the Git SHA, dirty-worktree flag and tool versions. A dirty candidate is for local review only; rebuild from the approved clean commit before publication. Checksums detect byte changes, not publisher identity; these candidates are unsigned.

Verify on Linux/macOS from the candidate directory:

```bash
sha256sum -c SHA256SUMS
```

On Windows, use `Get-FileHash -Algorithm SHA256 <file>` and compare every deliverable against `SHA256SUMS`. A checksum failure blocks reuse of that candidate.

## Installed-package smoke check

The examples below use the 0.3.7 source metadata. Substitute the actual filenames from your local candidate build. The public desktop release does not require a wheel.

Create a separate clean virtual environment, install the candidate wheel with its dependencies and run outside the source checkout:

```bash
python -m venv /tmp/cutvoke-wheel-check
/tmp/cutvoke-wheel-check/bin/python -m pip install /absolute/path/to/candidate/cutvoke-0.3.7-py3-none-any.whl
cd /tmp
/tmp/cutvoke-wheel-check/bin/cutvoke doctor --json
/tmp/cutvoke-wheel-check/bin/python /absolute/path/to/checkout/skills/cutvoke-editor/scripts/demo.py --output /tmp/cutvoke-candidate-demo
```

Use equivalent venv paths on Windows. Confirm that `cutvoke.__file__` resolves inside that new environment. Then launch its `cutvoke serve --data /tmp/cutvoke-candidate-demo/data`, open the browser and check available media, playback, a saved caption change and an export. Inspect pictures around each cut, verify stream size/rate/duration, fully decode MP4, check non-silent/unclipped audio and editable-package reimport. Do not infer subjective listening from audio measurements.

Also build a wheel from the source archive in a fresh directory, without the original checkout's `.artifacts/`:

```bash
python -m pip wheel --no-deps /absolute/path/to/candidate/cutvoke-0.3.7.tar.gz --wheel-dir /tmp/cutvoke-source-rebuild
```

The **Package candidate** manual Actions workflow performs these source/wheel checks and retains artifacts for review. It requests only read access to repository contents. It does not publish a Release. The normal CI still runs the supported Python matrix and browser workflow before an approved candidate is selected.

## Windows portable candidate

The Windows x64 **folder ZIP** is now a separately verified deliverable; see
[the user download guide](../user/installation.md#windows-portable-x64) and
[its originating build/evidence](windows-portable-verification.json). The
workflow builds fixed dependencies, retains third-party notices/corresponding
FFmpeg source, extracts the shipped ZIP and actually starts `CutVoke.exe` on
Windows. It validates GUI/health, offline resource integrity, stdio MCP,
import/preview/export/full decode, persistence, cleanup and read-only data
protection. It does not run an installer or modify global PATH/registry.
Use the release metadata above for the unsigned v0.3.7 Windows portable ZIP. The linked verification JSON retains its historical 0.3.1 baseline. Human device,
native picker, GPU/audio and SmartScreen checks remain separate.

## Legacy Windows installer boundary

The existing `tools/build/build-cutvoke-desktop.cmd` builds a Windows x64 Electron/NSIS installer using a PyInstaller engine. It bundles the discovered FFmpeg/ffprobe binaries. Its config currently disables executable signing; a generated `.exe` must be described as unsigned until a verified signing process exists.

Before offering that installer target, use an actual Windows host to build, install under a normal user, start, import through MCP, hand off to the GUI, preview/edit/export, restart, uninstall and verify project preservation. Record the installer SHA, Windows version/architecture, FFmpeg build, signature status and actual results. Portable ZIP evidence does not claim installer/uninstaller acceptance.

Inspect the exact FFmpeg build's license and enabled libraries before redistribution. Record upstream source/build attribution and required license/notices/source obligations for FFmpeg, Electron and any bundled assets. CutVoke's MIT license does not relicense third-party binaries. The source/wheel candidate above does not bundle FFmpeg; this avoids asserting that a particular FFmpeg binary is cleared for redistribution.

## Publication decision

Return the exact filenames and hashes, originating SHA/CI, tested platforms, outstanding platform checks, signature status and license restrictions to the maintainer. Recommend source + Python wheel first if only the Linux source/wheel path has been accepted. Create a GitHub pre-release or publish binaries only after that actual set is approved. No credentials or extra permissions are required for local preparation.

## 简体中文

先生成候选源码包/wheel、校验清单与版本说明草案，在干净环境安装并从源码包重建。候选包不是正式发行；`dirty:true` 的产物只供本地审查，公开前需从获准的干净提交重新构建。

v0.3.7 正式版的四个桌面包均来自 `556985cc`。Windows 便携 ZIP 与 Linux 压缩包未签名，两个架构的 macOS 应用均经 Developer ID 签名和 Apple 公证。请用同一发行版的 `SHA256SUMS` 与 `BUILD-INFO.json` 核对文件、源提交和验收范围。预览版与正式版可能使用相同的内部版本号。
