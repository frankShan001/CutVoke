"""External editor tools, including explicitly invoked optional local models.

Both MCP and HTTP use these adapters and the same EditService/preview queue.
"""
from __future__ import annotations

import base64
import copy
import hashlib
import json
import os
import tempfile
import threading
import uuid
from pathlib import Path

from cutvoke.domain.protocol import ErrorCode
from cutvoke.editing.service import EditError
from cutvoke.editing.command_schema import SECONDS
from cutvoke.editing.effect_modules import RECIPE_SCHEMA, PRIVACY
from cutvoke.interfaces.creative_guides import GUIDE_FILES
from cutvoke.interfaces.creative_workflow import TOOL as CREATIVE_TOOL, CreativeWorkflow
from cutvoke.interfaces.generated_render import TOOL as GENERATED_RENDER_TOOL


def _tool(name, description, properties, required=()):
    return {"name": name, "description": description, "inputSchema": {
        "type": "object", "properties": properties, "required": list(required),
        "additionalProperties": False}}


STRING = {"type": "string", "minLength": 1}
LIMIT = {"type": "integer", "minimum": 1, "maximum": 50, "default": 20}
PAGE = {"offset": {"type": "integer", "minimum": 0}, "limit": LIMIT}
PROJECT = {"projectId": STRING}
REVISION = {**PROJECT, "expectedRevision": STRING}
AGENT_TOOLS = [
    CREATIVE_TOOL,
    GENERATED_RENDER_TOOL,
    _tool('transition_preview', 'Render quarter/middle/three-quarter transition pictures, optionally beside a plain dissolve. Read-only; returns at most six PNGs and their revision, without changing the project.',
          {**REVISION,'clipId':STRING,'fractions':{'type':'array','minItems':1,'maxItems':3,
             'items':{'type':'number','minimum':.05,'maximum':.95}},
           'width':{'type':'integer','minimum':160,'maximum':1280,'default':640},
           'compareDissolve':{'type':'boolean','default':True}},('projectId','clipId')),
    _tool("project_directory", "Read a project's independent folder, or preview/migrate a legacy project. Migration copies referenced media and retained history, preserves originals, and requires the latest plan token. Close the app before physically moving a folder.",
          {**PROJECT, "operation": {"type": "string", "enum": ["info", "plan", "migrate", "rollback"], "default": "info"},
           "token": STRING, "directory": STRING}, ("projectId",)),
    _tool("project_directory_open", "Open/register a moved or backed-up project directory, or its project.cutvoke file. An existing online copy with the same projectId must be closed and moved first.",
          {"path": STRING}, ("path",)),
    _tool("editor_help", "START HERE if unfamiliar with CutVoke. Default {} gives compact onboarding. For substantial creative work topic=creative gives a small three-layer index; add guide=<id> to load one principle/work-type/project-plan reference. Local corrections stay local. No external Skill/source-code access needed. Before unfamiliar edits request topic=command with command name and effectId for exact params.",
          {"topic": {"type": "string", "enum": ["overview", "creative", "time", "editing", "errors", "recipes", "command", "sharing", "local-models", "agent-bridge", "generated-media", "generated-render"], "default": "overview"},
           "guide": {"type": "string", "enum": list(GUIDE_FILES)},
           "command": STRING, "effectId": STRING, "recipe": STRING}),
    _tool("effect_module_save", "Save a content-free reusable effect recipe locally (MIT). No project/media/text inputs accepted. Discover allowed schemas with effect_module_list(includeSchemas=true). Return privacyNotice verbatim to the user when proposing sharing.",
          {"recipe": RECIPE_SCHEMA}, ("recipe",)),
    _tool("effect_module_list", "List local reusable effect modules, get one by moduleId, or discover safe creation schemas. No project content is read. Apply via command_preview/command_apply type=effectModule.apply, with revision/lease and one undo point.",
          {"moduleId": STRING, "includeSchemas": {"type": "boolean", "default": False}, **PAGE}),
    _tool("effect_module_export", "Create a local MIT contribution ZIP containing only validated settings and generated generic docs. No user videos/images/audio/text/captions/projects/paths/history; no upload. Show privacyNotice verbatim and request explicit user consent before any public submission. Never substitute project_package/project_archive or add project previews.",
          {"moduleId": STRING, "outPath": STRING}, ("moduleId",)),
    _tool("effect_module_import", "Import only the four exact generated files of a content-free effect ZIP; reject extra assets, custom text or code. Saves in the local library; no upload or project changes.",
          {"path": STRING}, ("path",)),
    _tool("project_list", "分页查找已有工程，返回 ID、名称、revision。先查找再打开。",
          {"query": {"type": "string"}, **PAGE}),
    _tool("project_clone", "复制当前 revision 为新的可编辑工程；原工程不变，副本从 revision 0 开始。",
          {**REVISION, "newProjectId": STRING, "name": {"type": "string"}},
          ("projectId", "expectedRevision")),
    _tool("commands_list", "按命令名检索编辑参数，默认返回每个命令的 payload inputSchema；includeSchemas=false 仅返回轻量目录（省略 params/inputSchema）。先查询再填 payload；详情用 editor_help(topic=command, command=..., effectId=...)。previewSupported 只表示能否预演，不表示无副作用。批量编辑用 edit.batch。",
          {"type": STRING, "query": {"type": "string"},
           "includeSchemas": {"type": "boolean", "default": True}, **PAGE}),
    _tool("media_import", "每批最多 32 个文件。流式复制本机素材到持久素材库，探测尺寸/声音/时长；传 projectId 保存到该工程素材表，同一内容重复导入返回同一 assetId。不会创建时间线片段。",
          {**PROJECT, "paths": {"type": "array", "minItems": 1, "maxItems": 32, "items": STRING}}, ("paths",)),
    _tool("generated_source", "List or inspect verified inert source ZIPs for media used by this project, or explicitly restore one into a NEW outPath directory. Never overwrites existing files, executes source, installs dependencies or edits the timeline. project_package includes referenced archives; unpacking retains ZIPs without extracting inputs. Cache index and undeclared dependencies are excluded.",
          {**PROJECT, "operation": {"type": "string", "enum": ["list", "inspect", "restore"]},
           "bundleId": STRING, "outPath": STRING}, ("projectId", "operation")),
    _tool("generated_media", "Inspect/import an externally rendered code-video manifest (v1). Verify declared source/output hashes and video frame contract; import returns an ordinary assetId and inert source ZIP. Never executes source, downloads dependencies, or changes the timeline. Use clip.insert/asset.swap with revision and lease for edits. project_package includes archives for referenced media; generated_source inspects/restores them explicitly. Alpha pixels and creative quality require separate review.",
          {**PROJECT, "operation": {"type": "string", "enum": ["inspect", "import"]},
           "manifestPath": STRING}, ("projectId", "operation", "manifestPath")),
    _tool("media_list", "分页检索持久素材库；可按类型、名称、工程已用/未用过滤。返回可直接用于 clip.insert 的 assetId。",
          {**PROJECT, "query": {"type": "string"}, "kind": {"type": "string", "enum": ["image", "video", "audio"]},
           "used": {"type": "boolean"}, **PAGE}),
    _tool("media_inspect", "探测一个已导入素材或本机源文件，返回视频/音频信息与可用时长。",
          {"assetId": STRING, "path": STRING}),
    _tool("resources_list", "检索可用的内置预制效果/标题/转场，返回 presetId、参数、适用对象；使用 builtinPreset.apply 提交。",
          {"query": {"type": "string"}, "family": {"type": "string", "enum": ["fx", "transition", "animation", "text", "filter", "sticker", "personFx"]},
           "appliesTo": {"type": "string", "enum": ["image", "video", "audio", "text"]},
           "presetId": STRING, **PAGE}),
    _tool("preview_compare", "Render same-timestamp before/after PNG pairs for a preview-supported command without committing it. Requires the current revision; at most 3 times / 6 images, ordered before then after for each time. Both sides include captions. Times must exist in both timelines. Local preview cache files are created; project, history and revision stay unchanged. Recheck revision before applying the command.",
          {**REVISION, "type": STRING, "payload": {"type": "object"},
           "times": {"type": "array", "minItems": 1, "maxItems": 3,
                     "items": {"type": "number", "minimum": 0}},
           "width": {"type": "integer", "minimum": 160, "maximum": 1920, "default": 960}},
          ("projectId", "expectedRevision", "type", "payload", "times")),
    _tool("preview_frames", "查看工程或素材在指定秒数的实际画面，返回 PNG 图片供视觉检查。工程画面含文字轨和字幕，并标注渲染 revision；每个非空帧返回实际 PNG 字节的 sha256 与 sizeBytes（不是感知哈希或持久存档）；一次最多 6 帧。",
          {**REVISION, "assetId": STRING, "path": STRING,
           "includeReviewGuide": {"type": "boolean", "default": False,
                                  "description": "For a project only: composite its current sequence's configured review guide into these PNGs. Never changes exports."},
           "times": {"type": "array", "minItems": 1, "maxItems": 6,
                     "items": {"type": "number", "minimum": 0}},
           "width": {"type": "integer", "minimum": 160, "maximum": 1920, "default": 960}}, ("times",)),
    _tool("review_title_path_samples", "Recommend up to four actual frame indices for a visible title's authored horizontal spatial path: first/last and minimum/maximum x within an explicit half-open hold. Read-only; current revision required; max 12000 frame positions. No frames rendered, intent inferred or visual verdict. Inspect the suggested previewCall and absolute frame indices in a full export of the same revision and FPS; other export ranges/clocks require explicit mapping.",
          {**REVISION, "clipId": STRING, "holdStart": SECONDS, "holdEnd": SECONDS},
          ("projectId", "expectedRevision", "clipId", "holdStart", "holdEnd")),
    _tool("preview_audio", "Inspect composed timeline audio around a cut. Returns stereo WAV audio plus per-channel peak bins from the same samples, with revision and sample-clock bounds. Read-only, one window up to 5 seconds; nested compounds are rejected; mixer preparation can time out on complex projects. Peaks are not speech recognition or proof of a clean edit.",
          {**REVISION, "time": {"type": "number", "minimum": 0},
           "radius": {"type": "number", "minimum": 0.05, "maximum": 2.5, "default": 0.5}},
          ("projectId", "expectedRevision", "time")),
    _tool("preview_prepare", "异步准备完整的连续预览；返回 jobId，随后调用 preview_job 查询或取消。视频底层含文字轨，字幕由人类编辑器叠加；视觉验收用 preview_frames。",
          REVISION, ("projectId", "expectedRevision")),
    _tool("preview_job", "查询/取消预览任务；完成返回本机可播放文件路径。标准 MCP 自动更新保留任务；整个服务关闭后可重新提交并复用磁盘缓存。",
          {**PROJECT, "jobId": STRING, "action": {"type": "string", "enum": ["status", "cancel"], "default": "status"}},
          ("projectId", "jobId")),
    _tool("export_job", "非阻塞查询/取消导出任务。用 command_apply export.enqueue 创建任务，传 expectedRevision、outPath、quality、range；queued/running 时按返回的 pollAfterSeconds（秒）等待再查询；终态为 null，停止轮询，succeeded 时读取 result.output_path。使用有界超时。",
          {**PROJECT, "jobId": STRING, "action": {"type": "string", "enum": ["status", "cancel"], "default": "status"}},
          ("projectId", "jobId")),
    _tool("project_events", "分页读取实际操作者、修改对象与版本事件，用于核对 Agent 修改、人工接手和撤销历史。nextAfterSeq 可用于下次增量读取。",
          {**PROJECT, "afterSeq": {"type": "integer", "minimum": -1}, "limit": LIMIT}, ("projectId",)),
    _tool("project_package", "将工程与引用素材打包为可继续编辑的交接文件；默认拒绝覆盖已有文件。",
          {**REVISION, "outPath": STRING, "overwrite": {"type": "boolean", "default": False}},
          ("projectId", "expectedRevision", "outPath")),
    _tool("project_archive", "保存可重新打开的原生工程包，附制作事件、保留的历史快照、导出记录和可选抽帧。不会修改工程；抽帧不是剪辑过程录屏。未指定 outPath 时写入本地 archives 目录。",
          {**REVISION, "outPath": STRING, "overwrite": {"type": "boolean", "default": False},
           "frameTimes": {"type": "array", "maxItems": 6, "items": {"type": "number", "minimum": 0}}},
          ("projectId", "expectedRevision")),
]
from cutvoke.interfaces.local_models import tool_specs as _local_model_tools
AGENT_TOOLS.extend(_local_model_tools())


def project_listing(service, arguments):
    """Read the library without initializing optional media/render services."""
    store = service.store
    items = store.list_projects() if store else [
        {"id": p.project_id, "name": p.name, "revision": p.revision}
        for p in service._projects.values()]
    query = arguments.get('query', '').casefold()
    return AgentTools._page([p for p in items if query in
                            (p['name'] + ' ' + p['id']).casefold()], arguments, 'projects')


class AgentTools:
    def __init__(self, api):
        self.api = api
        self.service = api.service
        self.render = api.render

    def call(self, name, arguments):
        inherited_preview = False
        if name == "preview_job" and arguments.get("jobId"):
            try:
                job = self.api._preview_preparation.get(arguments["jobId"])
                inherited_preview = job.get("projectId") == arguments.get("projectId")
            except KeyError:
                pass
        if arguments.get("assetId") and not arguments.get("projectId"):
            from cutvoke.storage.project_directory import ProjectLibraryStore
            store = self.service.store
            if isinstance(store, ProjectLibraryStore):
                owner = store.owner_of_asset(arguments["assetId"])
                if owner:
                    return AgentTools(self.api.project_api(owner)).call(name, arguments)
        if arguments.get("projectId") and not inherited_preview and name not in ("project_clone", "project_directory"):
            target = self.api.project_api(arguments["projectId"])
            if target is not self.api:
                return AgentTools(target).call(name, arguments)
        handler = getattr(self, name, None)
        if name in {tool['name'] for tool in _local_model_tools()}:
            from cutvoke.interfaces.local_models import call
            return {'ok':True,**call(self,name,arguments)}
        if not any(tool["name"] == name for tool in AGENT_TOOLS) or handler is None:
            raise ValueError(f"unknown agent tool: {name}")
        return {"ok": True, **handler(arguments)}

    def project_directory(self, arguments):
        from cutvoke.interfaces.project_directories import directory_endpoint
        operation = arguments.get("operation", "info")
        parts = ["api", "v1", "projects", arguments["projectId"], "directory"]
        if operation != "info":
            parts.append(operation)
        status, result = directory_endpoint(self.api, "GET" if operation == "info" else "POST", parts, arguments)
        if status != 200:
            raise ValueError(result.get("error", {}).get("message", "project directory operation failed"))
        return result

    def project_directory_open(self, arguments):
        from cutvoke.interfaces.project_directories import directory_endpoint
        _, result = directory_endpoint(self.api, "POST", ["api", "v1", "project-directories", "open"], arguments)
        return result

    def _project(self, a):
        project = copy.deepcopy(self.service.get_project(a["projectId"]))
        if a.get("expectedRevision") is not None and project.revision != a["expectedRevision"]:
            raise EditError(ErrorCode.REVISION_CONFLICT,
                            f"expected revision {a['expectedRevision']}, current {project.revision}", retryable=True)
        return project

    @staticmethod
    def _page(items, a, key):
        offset, limit = a.get("offset", 0), a.get("limit", 20)
        return {key: items[offset:offset + limit], "total": len(items),
                "nextOffset": offset + limit if offset + limit < len(items) else None}

    def project_list(self, a):
        return project_listing(self.service, a)

    def project_clone(self, a):
        project = self._project(a)
        source_id, source_revision = project.project_id, project.revision
        project.revision = "0"
        project.name = a.get("name", project.name + "｜副本")
        imported = self.service.import_project(project, project_id=a.get("newProjectId"))
        return {"projectId": imported.project_id, "revision": imported.revision,
                "sourceProjectId": source_id, "sourceRevision": source_revision}

    def commands_list(self, a):
        entries = self.service.command_catalog(include_schemas=a.get("includeSchemas", True))
        query = a.get("query", "").casefold()
        entries = [item for item in entries if (not a.get("type") or item["type"] == a["type"])
                   and query in (item["type"] + " " + item["description"]).casefold()]
        return self._page(entries, a, "commands")

    def editor_help(self, a):
        from cutvoke.interfaces.editor_guide import EditorGuide
        return {"help": EditorGuide(self.service).help(a)}

    def creative_workflow(self, a):
        return CreativeWorkflow(self.service).call(a)

    def effect_module_save(self, a):
        return self.service.effect_modules.save(a["recipe"])

    def effect_module_list(self, a):
        library = self.service.effect_modules
        result = ({"moduleId": a["moduleId"], "module": library.load(a["moduleId"]),
                   "privacyNotice": dict(PRIVACY), "uploaded": False} if a.get("moduleId")
                  else library.list(a.get("offset", 0), a.get("limit", 20)))
        if a.get("includeSchemas"):
            result["creationSchemas"] = library.schemas()
        return result

    def effect_module_export(self, a):
        return self.service.effect_modules.export(a["moduleId"], a.get("outPath"))

    def effect_module_import(self, a):
        return self.service.effect_modules.import_package(a["path"])

    def media_import(self, a):
        store = self.service.store
        if not store:
            raise ValueError("persistent storage is required for media_import")
        root = Path(self.api.media_dir).resolve()
        root.mkdir(parents=True, exist_ok=True)
        assets = []
        for value in a["paths"]:
            source = Path(value).expanduser().resolve(strict=True)
            if not source.is_file():
                raise ValueError(f"not a media file: {source}")
            before = source.stat()
            fd, temporary = tempfile.mkstemp(prefix="import-", suffix=source.suffix.lower(), dir=root)
            try:
                digest = hashlib.sha256()
                with source.open("rb") as incoming, os.fdopen(fd, "wb") as outgoing:
                    while chunk := incoming.read(1024 * 1024):
                        digest.update(chunk)
                        outgoing.write(chunk)
                after = source.stat()
                if (before.st_size, before.st_mtime_ns) != (after.st_size, after.st_mtime_ns):
                    raise ValueError(f"media changed during import: {source}")
                asset_id = "asset_" + digest.hexdigest()
                existing = store.get_asset(asset_id)
                managed = self.api._imported_media_path(existing) if existing else None
                if managed and managed.is_file():
                    assets.append(existing)
                    continue
                info = self.render.probe_media(temporary)
                if not info.get("has_video") and not info.get("has_audio"):
                    raise ValueError(f"no decodable media streams: {source}")
                # New imports use the same ledger layout as Web uploads. Keep
                # a missing legacy import's path when restoring its bytes so
                # existing project/history references become usable again too.
                target = managed or root / (asset_id + source.suffix.lower())
                target.parent.mkdir(parents=True, exist_ok=True)
                os.replace(temporary, target)
                assets.append(store.add_asset(
                    asset_id=asset_id, name=source.name, path=str(target), size=after.st_size,
                    kind=self.api._infer_kind(source.name, info.get("has_video"), info.get("has_audio")),
                    duration=info.get("duration") or None, has_video=bool(info.get("has_video")),
                    has_audio=bool(info.get("has_audio")), width=info.get("width"), height=info.get("height")))
            finally:
                Path(temporary).unlink(missing_ok=True)
        return {"assets": assets, "count": len(assets)}

    def media_list(self, a):
        items = self.service.store.list_assets() if self.service.store else []
        used = set()
        revision = None
        if a.get("projectId"):
            project = self._project(a)
            revision = project.revision
            def collect(sequence):
                for track in sequence.tracks:
                    for clip in track.clips:
                        used.add(clip.asset_ref.asset_id)
                        used.add(clip.asset_ref.source_path)
                        if clip.nested:
                            collect(clip.nested)
            for sequence in project.sequences:
                collect(sequence)
        elif "used" in a:
            raise ValueError("projectId is required with used")
        query = a.get("query", "").casefold()
        filtered = []
        for item in items:
            if a.get("kind") and item["kind"] != a["kind"]:
                continue
            if query not in item["name"].casefold():
                continue
            is_used = item["assetId"] in used or item["path"] in used
            if "used" in a and a["used"] != is_used:
                continue
            filtered.append({**item, "used": is_used,
                             "available": self.api._asset_media_path(item) is not None})
        return {"revision": revision, **self._page(filtered, a, "assets")}

    def generated_media(self, a):
        from cutvoke.storage.generated_media import snapshot, inspect_render, publish_source_archive, file_hash
        project = self._project(a)
        with snapshot(a["manifestPath"]) as (manifest, stage, rendered):
            result = inspect_render(manifest, rendered, self.render.ffprobe)
            result.update({"projectId": project.project_id, "revision": project.revision,
                           "timelineChanged": False, "operation": a["operation"]})
            if a["operation"] == "import":
                if not self.service.store:
                    raise ValueError("persistent storage is required for generated_media import")
                existing = self.service.store.get_asset(result["assetId"])
                managed = self.api._imported_media_path(existing) if existing else None
                if managed and managed.is_file() and file_hash(managed) != manifest["output"]["sha256"]:
                    raise ValueError("existing generated media failed integrity check; restore/relink it before retrying")
                # Import precisely the bytes checked above, using the same scoped
                # ledger as Web uploads and ordinary media_import.
                asset = self.media_import({"paths": [str(rendered)]})["assets"][0]
                if asset["assetId"] != result["assetId"]:
                    raise ValueError("generated-media import identity mismatch")
                archive = publish_source_archive(manifest, stage,
                    Path(self.api.media_dir) / ".generated", result["bundleId"])
                result.update({"asset": asset, "sourceArchive": archive})
            return result

    def generated_render(self, a):
        from cutvoke.interfaces.generated_render import GeneratedRender
        return GeneratedRender(self).call(a)

    def generated_source(self, a):
        from cutvoke.storage.generated_media import file_hash
        from cutvoke.storage.generated_sources import referenced_sources, restore_source_archive, SHA
        from cutvoke.storage.projectpack import _collect_asset_refs
        project = self._project(a)
        operation = a["operation"]
        if operation == "list":
            if a.get("bundleId") or a.get("outPath"):
                raise ValueError("list accepts projectId and operation only")
        elif not a.get("bundleId") or not SHA.fullmatch(a["bundleId"]):
            raise ValueError("inspect/restore requires a lowercase SHA256 bundleId")
        if operation == "restore" and not a.get("outPath"):
            raise ValueError("restore requires a new outPath directory")
        if operation == "inspect" and a.get("outPath"):
            raise ValueError("inspect does not accept outPath")
        paths = {Path(ref.source_path) for ref in _collect_asset_refs(project)}
        if any(not path.is_file() for path in paths):
            raise ValueError("relink missing project media before inspecting generated sources")
        directories = {path.parent / ".generated" for path in paths}
        directories.add(Path(self.api.media_dir) / ".generated")
        archives = referenced_sources({file_hash(path) for path in paths}, directories)
        result = {"projectId": project.project_id, "revision": project.revision,
                  "timelineChanged": False, "runtimeExecuted": False}
        if operation == "list":
            return {**result, "archives": [{key: item[key] for key in
                ("bundleId", "path", "sha256", "size", "outputSha256")} for item in archives]}
        selected = next((item for item in archives if item["bundleId"] == a["bundleId"]), None)
        if selected is None:
            raise ValueError("source bundle not found for referenced project media")
        if operation == "inspect":
            return {**result, "sourceArchive": selected}
        destination = self.service.output_path(project.project_id, a["outPath"], suffix="")
        return {**result, "restored": restore_source_archive(selected, destination)}

    def _source(self, a):
        if bool(a.get("assetId")) == bool(a.get("path")):
            raise ValueError("provide exactly one of assetId or path")
        if a.get("assetId"):
            asset = self.service.store.get_asset(a["assetId"]) if self.service.store else None
            if asset is None:
                raise EditError("NOT_FOUND", "asset not found")
            return Path(asset["path"]).resolve(strict=True)
        return Path(a["path"]).expanduser().resolve(strict=True)

    def media_inspect(self, a):
        path = self._source(a)
        return {"path": str(path), **self.render.probe_media(str(path))}

    def resources_list(self, a):
        from cutvoke.storage.preset_catalog import PresetCatalog
        from cutvoke.storage.resource_pack import active_resource_pack_root
        catalog = PresetCatalog.builtin(self.service._effects, package_root=active_resource_pack_root(self.api.media_dir))
        query = a.get("query", "").casefold()
        items = [p for p in catalog.all() if (not a.get("family") or p.family == a["family"])
                 and (not a.get("appliesTo") or a["appliesTo"] in p.applies_to)
                 and (not a.get("presetId") or a["presetId"] == p.id)
                 and query in (p.name + " " + p.id + " " + p.subcategory).casefold()]
        # Only inspect qualification/media for the requested page.
        page = self._page(items, a, "presets")
        page["presets"] = [p.to_dict() for p in page["presets"]]
        return page

    def transition_preview(self, a):
        from cutvoke.rendering.effects import find_transition
        project=self._project(a)
        clip=next((clip for track in project.sequence.tracks for clip in track.clips if clip.id==a['clipId']),None)
        if clip is None: raise ValueError('transition clip not found')
        transition=find_transition(clip,self.service._effects)
        if transition is None: raise ValueError('clip has no transition')
        duration=float(transition.get('params',{}).get('duration',.6))
        track=next(track for track in project.sequence.tracks if any(item.id==clip.id for item in track.clips))
        ordered=sorted(track.clips,key=lambda item:item.timeline_start)
        index=next(i for i,item in enumerate(ordered) if item.id==clip.id)
        if index==0 or ordered[index-1].timeline_end!=clip.timeline_start:
            raise ValueError('transition preview requires an adjacent outgoing clip')
        duration=min(duration,float(ordered[index-1].duration.to_fraction())/2,
                     float(clip.duration.to_fraction())/2)
        fractions=a.get('fractions',[.25,.5,.75])
        times=[float(clip.timeline_start.to_fraction())+fraction*duration for fraction in fractions]
        options={'projectId':a['projectId'],'times':times,'width':a.get('width',640)}
        current=self.preview_frames(options,_project_override=project)
        variants=[{'kind':'current','effectId':transition['effectId'],'frames':current['frames']}]
        images=list(current['_images'])
        if a.get('compareDissolve',True):
            clip.effects=[effect for effect in clip.effects if not effect.get('effectId','').startswith('cutvoke.transition.')]
            clip.effects.append({'effectId':'cutvoke.transition.crossfade','version':'1.0.0','params':{'duration':duration}})
            dissolve=self.preview_frames(options,_project_override=project)
            variants.append({'kind':'crossfade','frames':dissolve['frames']}); images.extend(dissolve['_images'])
        return {'projectId':a['projectId'],'revision':project.revision,'clipId':clip.id,'fractions':fractions,
                'effectiveDuration':duration,
                'variants':variants,'_images':images}

    def preview_compare(self, a):
        from cutvoke.domain.protocol import Actor, Command
        result = self.service.preview_command(Command(
            type=a["type"], payload=a["payload"], project_id=a["projectId"],
            expected_revision=a["expectedRevision"], actor=Actor("mcp", "agent")),
            include_project=True, include_before_project=True)
        before, after = result.pop("beforeProject"), result.pop("project")
        # Validate both bounds before producing any images, especially after cuts.
        for label, project in (("before", before), ("after", after)):
            duration = self.render._sequence_duration(project.sequence)
            if any(at >= duration for at in a["times"]):
                raise ValueError(f"times must be before the {label} timeline end ({duration}s)")
        pairs, images = [], []
        for at in a["times"]:
            pair = {"time": at}
            for label, project in (("before", before), ("after", after)):
                rendered = self.preview_frames({"projectId": a["projectId"],
                    "times": [at], "width": a.get("width", 960)}, _project_override=project)
                frame = dict(rendered["frames"][0])
                # Empty frames have no image block; indices make correspondence explicit.
                frame["imageIndex"] = len(images) if rendered["_images"] else None
                pair[label] = frame
                images.extend(rendered["_images"])
            pairs.append(pair)
        return {"projectId": a["projectId"], "revision": before.revision,
                "candidate": True, **result, "pairs": pairs, "_images": images}

    def preview_frames(self, a, _project_override=None):
        from cutvoke.domain.model import Project, Sequence, Track, Clip, AssetReference
        from cutvoke.domain.rational import Rational as R
        target_count = sum(bool(a.get(key)) for key in ("projectId", "assetId", "path"))
        if target_count != 1:
            raise ValueError("provide exactly one of projectId, assetId or path")
        if a.get("projectId"):
            project = _project_override or self._project(a)
        else:
            if a.get("expectedRevision"):
                raise ValueError("expectedRevision is only valid for a project")
            source = self._source(a)
            info = self.render.probe_media(str(source))
            if not info.get("has_video"):
                raise ValueError("media has no video frame; use media_inspect for audio")
            image = self.api._infer_kind(source.name, True, info.get("has_audio")) == "image"
            duration = max(a["times"]) + 1 if image else info.get("duration", 0)
            sequence = Sequence(id="source", width=info.get("width") or 1920, height=info.get("height") or 1080, fps=R.of(30))
            sequence.tracks = [Track(id="source-track", kind="video", clips=[Clip(
                id="source-clip", asset_ref=AssetReference("source-asset", str(source)),
                timeline_start=R.of(0), timeline_end=R.from_float(duration), source_start=R.of(0))])]
            project = Project("1", "source", "0", sequence)
        guide = None
        if a.get("includeReviewGuide"):
            if not a.get("projectId"):
                raise ValueError("a review guide needs a projectId")
            guide = self.api.review_guides.get(project.project_id, project.sequence)
        duration = self.render._sequence_duration(project.sequence)
        if any(t >= duration for t in a["times"]):
            raise ValueError(f"times must be before the timeline end ({duration}s)")
        width = a.get("width", 960)
        height = max(2, round(width * project.sequence.height / project.sequence.width))
        if height > 3840:
            raise ValueError("preview aspect ratio is too tall")
        # Unlike the Web base video, Agent pictures must include editable subtitles.
        identity = self.api._preview_preparation.identity(project)
        subtitles = [s.to_dict().get("captions", []) for s in project.sequences]
        # Older baked thumbnails never drew timed highlights across hard breaks.
        # Refresh those frames without evicting unrelated previews.
        multiline_words = any(
            cap.words and cap.wordHighlightColor and "\n" in cap.text
            for seq in project.sequences for cap in seq.captions
        )
        frame_version = "agent-frame-multiline-words-v2" if multiline_words else "agent-frame-v1"
        frames, images = [], []
        for at in a["times"]:
            key = hashlib.sha256(json.dumps([frame_version, identity, subtitles, at, width, height],
                                            sort_keys=True).encode()).hexdigest()
            name = f"frame_{key}.png"
            cache = self.api.preview_cache
            path = cache.get(name, validate=lambda p: Path(p).read_bytes()[:8] == b"\x89PNG\r\n\x1a\n")
            if not path:
                with self.api._preview_scheduler.slot(threading.Event()):
                    path = cache.get(name)
                    if not path:
                        temporary = str(cache.path(name)) + "." + uuid.uuid4().hex + ".building.png"
                        try:
                            result = self.render.extract_frame(project, at, temporary, size=(width, height), include_captions=True)
                            if result is None:
                                frames.append({"time": at, "empty": True})
                                continue
                            path = cache.publish(name, temporary)
                        finally:
                            Path(temporary).unlink(missing_ok=True)
            with cache.pin(path):
                data = Path(path).read_bytes()
            if guide is not None:
                from cutvoke.storage.review_guides import derivative, derivative_key
                name = "frame_" + derivative_key(data, guide) + ".png"
                # The decorated frame is a review-only derivative. The clean
                # PNG used by the preview renderer keeps its original name and bytes.
                data = derivative(data, guide)
                temporary = str(cache.path(name)) + "." + uuid.uuid4().hex + ".building.png"
                try:
                    Path(temporary).write_bytes(data)
                    path = cache.publish(name, temporary)
                finally:
                    Path(temporary).unlink(missing_ok=True)
            frames.append({"time": at, "path": path, "mimeType": "image/png", "empty": False,
                           "sha256": hashlib.sha256(data).hexdigest(), "sizeBytes": len(data)})
            images.append({"type": "image", "mimeType": "image/png", "data": base64.b64encode(data).decode()})
        return {"projectId": a.get("projectId"), "revision": project.revision, "frames": frames, "_images": images}

    def review_title_path_samples(self, a):
        from cutvoke.interfaces.review_title_path import title_path_samples
        if not isinstance(a.get("expectedRevision"), str) or not a["expectedRevision"]:
            raise ValueError("expectedRevision is required")
        return title_path_samples(self._project(a), a["clipId"], a["holdStart"], a["holdEnd"],
                                  self.render._static_frame_time)

    def preview_audio(self, a):
        from cutvoke.rendering.audio_inspection import inspect_audio
        project = self._project(a)
        return inspect_audio(self.render, self.api._audio_scheduler, project,
                             a["time"], a.get("radius", 0.5))

    def preview_prepare(self, a):
        return self.api._preview_preparation.submit(self._project(a))

    def preview_job(self, a):
        queue = self.api._preview_preparation
        job = queue.get(a["jobId"])
        if job["projectId"] != a["projectId"]:
            raise EditError("NOT_FOUND", "preview job not found for this project")
        if a.get("action") == "cancel":
            job = queue.cancel(a["jobId"])
        if job["state"] == "completed":
            path, _identity, _duration = queue.media(a["jobId"])
            job["path"] = path
        return job

    def export_job(self, a):
        # Reading another interface's live ledger must not initialize a queue
        # (which also performs restart recovery of its own interrupted work).
        store = self.service.store
        if store is not None:
            job = store.get_export_job(a["jobId"])
        else:
            queue = self.service._export_queue
            job = queue.get(a["jobId"]) if queue is not None else None
        if job is None or job["projectId"] != a["projectId"]:
            raise EditError("NOT_FOUND", "export job not found for this project")
        if a.get("action") == "cancel":
            queue = self.api._export_queue()
            queue.cancel(a["jobId"])
            job = queue.get(a["jobId"])
        # A response-only hint: never persist it or mutate the queue/ledger job.
        # null means stop polling, not an immediate retry.
        return dict(job, pollAfterSeconds=1 if job["status"] in ("queued", "running") else None)

    def project_events(self, a):
        project = self._project(a)
        after = a.get("afterSeq", -1)
        store = self.service.store
        events = store.events_since(project.project_id, after) if store else [
            event.to_dict() for event in self.service.events_since(project.project_id, "0")]
        events = events[:a.get("limit", 20)]
        return {"revision": project.revision, "events": events,
                "nextAfterSeq": events[-1].get("seq", after) if events else after,
                "lease": self.service.get_edit_lease(project.project_id)}

    def project_package(self, a):
        from cutvoke.storage.projectpack import pack_project
        project = self._project(a)
        path = Path(self.service.output_path(project.project_id, a["outPath"], suffix=".cvkpkg")).expanduser().resolve()
        if path.exists() and not a.get("overwrite", False):
            raise ValueError("output exists; choose another outPath or explicitly set overwrite")
        output = pack_project(project, str(path))
        return {"projectId": project.project_id, "revision": project.revision,
                "path": output, "sizeBytes": Path(output).stat().st_size}

    def project_archive(self, a):
        from datetime import datetime, timezone
        from cutvoke.storage.production_archive import write_archive
        from cutvoke.runtime import runtime_status
        self._project(a)
        if not self.service.store:
            raise ValueError('persistent storage is required for production archives')
        record = self.service.store.production_snapshot(a['projectId'])
        if record['project']['revision'] != a['expectedRevision']:
            raise EditError(ErrorCode.REVISION_CONFLICT, 'project changed before archive snapshot', retryable=True)
        default = Path(self.api.media_dir).parent / 'archives' / (
            datetime.now(timezone.utc).strftime('%Y%m%d-%H%M%S-') + uuid.uuid4().hex[:8] + '.cvkpkg')
        if self.api.workspace_root:
            default = self.api.workspace_root / 'backups' / default.name
        output = self.service.output_path(a['projectId'], a.get('outPath', str(default)), suffix='.cvkpkg')
        return write_archive(record, output, self.render,
                             frame_times=a.get('frameTimes', []), overwrite=a.get('overwrite', False),
                             runtime=runtime_status(self.api.runtime_info))
