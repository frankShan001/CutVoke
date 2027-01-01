"""Public Agent title path sampling: authored extrema, not a pixel verdict."""
from fractions import Fraction
import io
import math
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from PIL import Image

from cutvoke.editing.service import EditService
from cutvoke.interfaces.mcp_server import MCPServer
from cutvoke.rendering.render import RenderService
from cutvoke.storage.store import ProjectStore


def rat(n, d=1):
    return {"num": str(n), "den": str(d)}


def frac(doc):
    return Fraction(int(doc["num"]), int(doc["den"]))


class ReviewTitlePathSamplesTests(unittest.TestCase):
    tool = "review_title_path_samples"

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="cvk-title-review-")
        self.root = Path(self.tmp.name)
        self.store = ProjectStore(str(self.root / "projects.sqlite"))
        self.service = EditService(self.store)
        self.renderer = RenderService(gpu_effects=False)
        self.renderer.gpu_acceleration = False
        self.mcp = MCPServer(self.service, self.renderer, media_dir=str(self.root / "media"))
        self.call("create_project", projectId="p", width=320, height=480, fps=24)
        self.apply("clip.insert", {"trackId": "title-track", "createTrackKind": "text",
                                   "clipId": "title", "timelineStart": rat(1, 2),
                                   "timelineEnd": rat(3),
                                   "text": {"content": "WOW", "fontFamily": "Noto Sans SC",
                                            "fontSize": 120, "align": "center", "x": .5, "y": .5,
                                            "strokeWidth": 0, "shadow": 0,
                                            "color": "#FFFFFF"}})

    def tearDown(self):
        self.mcp.close()
        self.store.close()
        self.tmp.cleanup()

    def call(self, name, **args):
        result = self.mcp.call_tool(name, args)
        self.assertTrue(result["ok"], result)
        return result

    def apply(self, kind, payload):
        return self.call("command_apply", projectId="p", expectedRevision=self.service.get_project("p").revision,
                         type=kind, payload=payload)

    def args(self, **extra):
        return {"projectId": "p", "expectedRevision": self.service.get_project("p").revision,
                "clipId": "title", "holdStart": rat(1), "holdEnd": rat(3), **extra}

    def cubic(self, positive):
        # All knots x=160. Only cubic control handles encode the displacement.
        points = [dict(at=t, x=160, y=240) for t in (0, .5, 1.5, 2.5)]
        if positive:
            points[1].update(outX=64, timeEase=[.25, .1, .25, 1])
            points[2]["inX"] = 64
        else:
            # Deliberate entrance: this excursion is outside the explicit hold.
            points[0]["outX"] = 64
            points[1]["inX"] = 64
        self.apply("clip.motionPath", {"clipId": "title", "points": points})
        self.apply("sequence.configure", {"fps": rat(30000, 1001)})
        self.apply("clip.trim", {"clipId": "title", "timelineStart": rat(1), "sourceStart": rat(1, 2)})

    @staticmethod
    def center_offset(data):
        with Image.open(io.BytesIO(data)) as im:
            image = im.convert("L").point(lambda x: 255 if x > 80 else 0)
            bounds = image.getbbox()
            if not bounds:
                raise AssertionError("title was not rendered")
            return (bounds[0] + bounds[2] - im.width) / 2

    def assert_plan(self, result):
        self.assertEqual(result["fps"], rat(30000, 1001))
        self.assertEqual(result["firstFrameIndex"], 30)
        self.assertEqual(result["endFrameIndexExclusive"], 90)
        self.assertEqual(result["evaluatedAuthoredFrames"], 60)
        self.assertLessEqual(len(result["samples"]), 4)
        self.assertEqual(result["previewCall"]["arguments"]["expectedRevision"], result["revision"])
        self.assertNotIn("passed", result)
        self.assertNotIn("_images", result)
        self.assertNotIn("images", result)
        fps = frac(result["fps"])
        for sample in result["samples"]:
            self.assertEqual(frac(sample["frameTime"]), Fraction(sample["frameIndex"], 1) / fps)
            self.assertTrue(1 <= frac(sample["frameTime"]) < 3)
            self.assertTrue(1 <= sample["requestTime"] < 3)
            self.assertEqual(math.floor(sample["requestTime"] * float(fps) + 1e-7),
                             sample["frameIndex"])
        self.assertEqual(len({sample["frameIndex"] for sample in result["samples"]}),
                         len(result["samples"]))

    @unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "FFmpeg required")
    def test_interior_cubic_after_trim_and_ntsc_actual_pixels(self):
        for positive in (False, True):
            with self.subTest(positive=positive):
                # Reset original timing for the second command sequence; sample
                # sourceOrigin remains zero, sourceStart after trim is 1/2.
                if positive:
                    self.apply("clip.trim", {"clipId": "title", "timelineStart": rat(1, 2),
                                             "sourceStart": rat(0)})
                self.cubic(positive)
                snapshot = self.service.get_project("p").to_dict()
                events = self.call("project_events", projectId="p")["events"]
                with patch.object(self.renderer, "extract_frame") as extract:
                    result = self.call(self.tool, **self.args())
                    extract.assert_not_called()
                self.assert_plan(result)
                self.assertEqual(result, self.call(self.tool, **self.args()))
                status, http = self.mcp._agent_tools().api.handle("POST", "/api/v1/agent/" + self.tool,
                                                                 self.args(holdStart=1, holdEnd=3))
                self.assertEqual(status, 200, http)
                self.assertEqual(http, result)
                preview = self.call(result["previewCall"]["tool"], **result["previewCall"]["arguments"])
                self.assertEqual(preview["revision"], result["revision"])
                out = self.root / f"result-{positive}.mp4"
                self.call("export", projectId="p", expectedRevision=result["revision"],
                          outPath=str(out), quality="low")
                offsets = []
                for sample, frame in zip(result["samples"], preview["frames"]):
                    self.assertFalse(frame["empty"])
                    preview_offset = self.center_offset(Path(frame["path"]).read_bytes())
                    decoded = subprocess.check_output([
                        self.renderer.ffmpeg, "-v", "error", "-i", str(out), "-vf",
                        f"select=eq(n\\,{sample['frameIndex']})", "-fps_mode", "vfr",
                        "-frames:v", "1", "-f", "image2pipe", "-vcodec", "png", "-threads", "1", "pipe:1"])
                    export_offset = self.center_offset(decoded)
                    self.assertLessEqual(abs(preview_offset - export_offset), 1)
                    offsets.append((preview_offset, export_offset))
                if positive:
                    extreme = next(x for x in result["samples"] if "maximumAuthoredX" in x["reasons"])
                    self.assertGreater(extreme["authoredAnchorX"], 205)
                    self.assertTrue(any(a >= 45 and b >= 45 for a, b in offsets), offsets)
                else:
                    self.assertTrue(all(abs(a) <= 1 and abs(b) <= 1 for a, b in offsets), offsets)
                self.assertEqual(snapshot, self.service.get_project("p").to_dict())
                self.assertEqual(events, self.call("project_events", projectId="p")["events"])

    def test_discovery_and_validation_on_both_interfaces(self):
        self.cubic(True)
        api = self.mcp._agent_tools().api
        schema = next(t for t in self.mcp.list_tools() if t["name"] == self.tool)["inputSchema"]
        self.assertEqual(set(schema["required"]), {"projectId", "expectedRevision", "clipId", "holdStart", "holdEnd"})
        status, body = api.handle("GET", "/api/v1/agent/tools", {})
        self.assertEqual(status, 200)
        self.assertEqual(schema, next(t for t in body["tools"] if t["name"] == self.tool)["inputSchema"])
        stale = self.args(expectedRevision="0")
        result = self.mcp.call_tool(self.tool, stale)
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"]["code"], "REVISION_CONFLICT")
        status, body = api.handle("POST", "/api/v1/agent/" + self.tool, stale)
        self.assertEqual(status, 409)
        self.assertEqual(body["error"]["code"], "REVISION_CONFLICT")
        missing = self.args()
        missing.pop("expectedRevision")
        cases = [missing, self.args(clipId="missing"), self.args(holdEnd=4),
                 self.args(holdStart=0), self.args(holdEnd=1), self.args(holdEnd=True),
                 self.args(holdEnd=float("nan")), self.args(holdEnd=rat(1, 0)),
                 self.args(holdStart=rat(3001,3000), holdEnd=rat(3002,3000)),
                 self.args(holdEnd=10**50), self.args(extra=True)]
        snapshot = self.service.get_project("p").to_dict()
        for payload in cases:
            with self.subTest(payload=payload):
                result = self.mcp.call_tool(self.tool, payload)
                self.assertFalse(result["ok"], result)
                self.assertEqual("INVALID_ARGUMENT", result["error"]["code"])
                status, body = api.handle("POST", "/api/v1/agent/" + self.tool, payload)
                self.assertEqual(status, 400, body)
        self.assertEqual(snapshot, self.service.get_project("p").to_dict())

    def test_rejects_missing_path_and_overridden_path_and_direct_missing_revision(self):
        result = self.mcp.call_tool(self.tool, self.args())
        self.assertFalse(result["ok"])
        self.assertIn("saved spatial motion path", result["error"]["message"])
        self.cubic(True)
        missing = self.args()
        missing.pop("expectedRevision")
        api = self.mcp._agent_tools()
        with self.assertRaisesRegex(ValueError, "expectedRevision"):
            api.review_title_path_samples(missing)
        self.apply("clip.bind", {"clipId": "title", "param": "x",
                                 "binding": {"source": {"type": "constant", "value": 160}}})
        result = self.mcp.call_tool(self.tool, self.args())
        self.assertFalse(result["ok"])
        self.assertIn("linked/overridden", result["error"]["message"])
        status, http = api.api.handle("POST", "/api/v1/agent/" + self.tool, self.args())
        self.assertEqual(status, 400, http)

    def test_large_canvas_width_cap_and_explicit_frame_budget(self):
        self.cubic(True)
        self.apply("sequence.configure", {"width": 2160, "height": 3840})
        result = self.call(self.tool, **self.args())
        width = result["previewCall"]["arguments"]["width"]
        self.assertLessEqual(width, 1920)
        self.assertLessEqual(round(width * 3840 / 2160), 3840)
        self.apply("sequence.configure", {"width": 160, "height": 8192})
        result = self.mcp.call_tool(self.tool, self.args())
        self.assertFalse(result["ok"])
        self.assertIn("aspect ratio", result["error"]["message"])
        self.apply("sequence.configure", {"width": 2160, "height": 3840})
        self.apply("clip.trim", {"clipId": "title", "timelineEnd": rat(500)})
        blocked = self.mcp.call_tool(self.tool, self.args(holdEnd=500))
        self.assertFalse(blocked["ok"], blocked)
        self.assertIn("12000", blocked["error"]["message"])


if __name__ == "__main__":
    unittest.main()
