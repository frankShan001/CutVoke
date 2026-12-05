"""Plain-text subtitle exports must not orphan lines after empty rows."""

import tempfile
import unittest
from fractions import Fraction
from pathlib import Path

from cutvoke.domain.captions import export_picture_srt, parse_srt, parse_vtt
from cutvoke.domain.protocol import Actor, Command
from cutvoke.editing.service import EditService
from cutvoke.interfaces.mcp_server import MCPServer
from cutvoke.storage.store import ProjectStore


def _r(seconds):
    return {"num": str(seconds), "den": "1"}


class CaptionTextRoundtripTests(unittest.TestCase):
    def test_standalone_exports_keep_lines_times_and_following_cues(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp)
            db = str(path / "projects.sqlite")
            with ProjectStore(db) as store:
                service = EditService(store)
                service.create_project("source")
                for index, (start, end, text) in enumerate([
                    (0, 2, "周末 见面\r\n\r\n周末"),
                    (3, 4, "下一句\n \t\n还在"),
                    (4, 5, "正常\n换行"),
                ]):
                    project = service.get_project("source")
                    service.execute(Command(
                        type="caption.add", command_id=f"cue-{index}",
                        project_id="source", expected_revision=project.revision,
                        actor=Actor("human", "subtitle-roundtrip-test"),
                        payload={"text": text, "start": _r(start), "end": _r(end)},
                    ))
            with ProjectStore(db) as store:
                service = EditService(store)
                project = service.get_project("source")
                original = project.to_dict()
                cues = project.sequence.captions
                expected = [
                    ("周末 见面\n周末", Fraction(0), Fraction(2)),
                    ("下一句\n还在", Fraction(3), Fraction(4)),
                    ("正常\n换行", Fraction(4), Fraction(5)),
                ]

                def values(captions):
                    return [(cue.text, cue.start.to_fraction(), cue.end.to_fraction())
                            for cue in captions]

                server = MCPServer(service)
                try:
                    api = server._agent_tools().api
                    status, response = api.handle(
                        "GET", "/api/v1/projects/source/captions.srt", {})
                    self.assertEqual(status, 200, response)
                    srt = response["__text__"]
                    vtt_file = path / "source.vtt"
                    result = server.call_tool("command_apply", {
                        "projectId": "source", "expectedRevision": project.revision,
                        "type": "caption.exportVtt", "payload": {"outPath": str(vtt_file)},
                    })
                    self.assertTrue(result["ok"], result)

                    self.assertEqual(values(parse_srt(export_picture_srt(
                        cues, Fraction(0), Fraction(5)))), expected)
                    with self.subTest(format="srt"):
                        self.assertEqual(values(parse_srt(srt)), expected)
                        service.create_project("srt-copy")
                        self.assertEqual(service.import_srt("srt-copy", srt), 3)
                        self.assertEqual(values(service.get_project(
                            "srt-copy").sequence.captions), expected)
                    with self.subTest(format="vtt"):
                        vtt = vtt_file.read_text(encoding="utf-8")
                        self.assertEqual(values(parse_vtt(vtt)), expected)
                        copy = service.create_project("vtt-copy")
                        imported = server.call_tool("command_apply", {
                            "projectId": "vtt-copy", "expectedRevision": copy.revision,
                            "type": "caption.importVtt", "payload": {"text": vtt},
                        })
                        self.assertTrue(imported["ok"], imported)
                        self.assertEqual(values(service.get_project(
                            "vtt-copy").sequence.captions), expected)
                    self.assertEqual(service.get_project("source").to_dict(), original)
                finally:
                    server.close()
