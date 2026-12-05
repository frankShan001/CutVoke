"""Word timing follows the whole subtitle cue across hard line breaks."""

import unittest
from dataclasses import replace

from cutvoke.domain.model import Caption, CaptionWord
from cutvoke.domain.rational import Rational
from cutvoke.rendering.caption_render import build_ass


_RED = r"{\1c&H000000FF&}"
_BASE = r"{\1c&H00FFFFFF&}"


def _fixture(text="周末 见面\r\n\r\n周末", **kwargs):
    def ms(value):
        return Rational.of(value, 1000)

    return Caption(
        "caption", text, ms(0), ms(2300), fontSize=72,
        wordHighlightColor="#ff0000", words=[
            CaptionWord("周末", ms(100), ms(500)),
            CaptionWord("见面", ms(800), ms(1300)),
            CaptionWord("周末", ms(1600), ms(2000)),
        ], **kwargs,
    )


def _at(ass, centiseconds):
    def parse(value):
        hour, minute, last = value.split(":")
        second, fraction = last.split(".")
        return ((int(hour) * 60 + int(minute)) * 60 + int(second)) * 100 + int(fraction)

    events = []
    for line in ass.splitlines():
        if line.startswith("Dialogue: "):
            _, start, end, *_, text = line.split(",", 9)
            if parse(start) <= centiseconds < parse(end):
                events.append(text)
    return events


class MultilineCaptionWordHighlightTests(unittest.TestCase):
    def test_native_rows_preserve_breaks_and_distinguish_repeated_words(self):
        ass = build_ass([_fixture()], 360, 640)
        self.assertIn(_RED + "周末" + _BASE + r" 见面\N\N周末", _at(ass, 30)[0])
        self.assertIn(r"周末 见面\N\N" + _RED + "周末" + _BASE, _at(ass, 180)[0])
        self.assertNotIn(_RED, _at(ass, 60)[0])
        self.assertNotIn("\r", ass)

    def test_explicit_baselines_keep_the_other_row_in_base_color(self):
        ass = build_ass([_fixture(lineSpacing=1.25)], 360, 640)
        early = _at(ass, 30)
        middle = _at(ass, 100)
        late = _at(ass, 180)
        for events in [early, middle, late]:
            self.assertEqual(len(events), 2)
            self.assertEqual(sum(_RED in t for t in events), 1)
        self.assertIn(_RED + "周末", early[0])
        self.assertIn(_RED + "见面", middle[0])
        self.assertIn(_RED + "周末", late[1])
        self.assertTrue(all(_RED not in t for t in _at(ass, 60)))

    def test_typewriter_does_not_reveal_the_second_row_early(self):
        for spacing in (1.0, 1.25):
            with self.subTest(spacing=spacing):
                cue = _fixture(lineSpacing=spacing, animIn=900, animInStyle="typewriter")
                ass = build_ass([cue], 360, 640)
                early = _at(ass, 30)
                self.assertEqual(len(early), 1)
                self.assertEqual(sum(t.count("周末") for t in early), 1)
                self.assertIn(_RED + "周末", early[0])
                self.assertIn(_RED + "周末", _at(ass, 180)[-1])

    def test_unmappable_words_fail_closed_without_losing_the_caption(self):
        caption = replace(_fixture(), text="周末\n周末")
        ass = build_ass([caption], 360, 640)
        self.assertIn(r"周末\N周末", _at(ass, 30)[0])
        self.assertNotIn(_RED, ass)

    def test_persisted_cue_highlights_both_rows_in_preview_and_export(self):
        import hashlib
        import json
        import shutil
        import subprocess
        import tempfile
        from pathlib import Path

        from PIL import Image

        from cutvoke.domain.protocol import Actor, Command
        from cutvoke.editing.service import EditService
        from cutvoke.interfaces.mcp_server import MCPServer
        from cutvoke.rendering.render import RenderService
        from cutvoke.storage.store import ProjectStore

        if not shutil.which("ffmpeg") or not shutil.which("ffprobe"):
            self.skipTest("ffmpeg required")

        width, height = 360, 640

        def red_pixels(video, at):
            rgb = subprocess.run(
                ["ffmpeg", "-hide_banner", "-loglevel", "error", "-ss", str(at),
                 "-i", str(video), "-frames:v", "1", "-pix_fmt", "rgb24",
                 "-f", "rawvideo", "pipe:1"],
                capture_output=True, check=True, timeout=30,
            ).stdout
            self.assertEqual(len(rgb), width * height * 3)
            rows = [
                index // (width * 3) for index in range(0, len(rgb), 3)
                if rgb[index] > 80 and rgb[index] > rgb[index + 1] * 1.35
                and rgb[index] > rgb[index + 2] * 1.35
            ]
            return len(rows), sum(rows) / len(rows) if rows else None

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            image = root / "background.png"
            Image.new("RGB", (width, height), (20, 30, 60)).save(image)
            db = str(root / "projects.sqlite")
            for spacing in (1.0, 1.25):
                with self.subTest(spacing=spacing):
                    project_id = f"word-highlight-{spacing}"
                    with ProjectStore(db) as store:
                        service = EditService(store)
                        project = service.create_project(project_id, width=width,
                                                         height=height, fps=Rational.of(30))
                        service.execute(Command(
                            type="clip.insert",
                            payload={"trackId": "video", "createTrackKind": "video",
                                     "sourcePath": str(image),
                                     "timelineStart": {"num": "0", "den": "1"},
                                     "timelineEnd": {"num": "23", "den": "10"}},
                            command_id=project_id,
                            project_id=project_id,
                            expected_revision=project.revision,
                            actor=Actor("agent", "caption-highlight-test"),
                        ))
                        project = service.get_project(project_id)
                        project.sequence.captions.append(_fixture(
                            text="周末 见面\n周末", lineSpacing=spacing,
                            strokeWidth=0, shadow=0,
                        ))
                        store.save(project)

                    with ProjectStore(db) as reopened:
                        project = EditService(reopened).get_project(project_id)
                        caption = project.sequence.captions[0]
                        self.assertEqual(len(caption.words), 3)
                        self.assertEqual(caption.lineSpacing, spacing)

                        renderer = RenderService()
                        exported = root / f"{project_id}-export.mp4"
                        preview = root / f"{project_id}-preview.mp4"
                        renderer.render(project, str(exported), quality="low")
                        renderer.render_preview_window(project, str(preview), 0, 2.2)
                        for video in (exported, preview):
                            early, gap, middle, late = [
                                red_pixels(video, position)
                                for position in (0.3, 0.6, 1.0, 1.8)
                            ]
                            self.assertGreater(early[0], 100)
                            # Lossy preview/export can introduce a few red edge pixels.
                            self.assertLess(gap[0], 10)
                            self.assertGreater(middle[0], 100)
                            self.assertGreater(late[0], 100)
                            self.assertGreater(late[1], early[1] + 15)

                        # Seed a valid, stale baked frame under the previous key.
                        # A user must see the corrected highlight without clearing
                        # their cache or changing the project revision.
                        server = MCPServer(EditService(reopened), renderer)
                        try:
                            api = server._agent_tools().api
                            identity = api._preview_preparation.identity(project)
                            subtitles = [
                                seq.to_dict().get("captions", []) for seq in project.sequences
                            ]
                            legacy_key = hashlib.sha256(json.dumps([
                                "agent-frame-v1", identity, subtitles, 1.8, width, height,
                            ], sort_keys=True).encode()).hexdigest()
                            legacy = root / f"{project_id}-legacy.png"
                            Image.new("RGB", (width, height), (20, 30, 60)).save(legacy)
                            api.preview_cache.publish(f"frame_{legacy_key}.png", str(legacy))

                            args = {"projectId": project_id, "times": [1.8], "width": width}
                            result = server.call_tool("preview_frames", args)
                            self.assertTrue(result["ok"], result)
                            frame = result["frames"][0]
                            with Image.open(frame["path"]) as rendered:
                                channels = iter(rendered.convert("RGB").tobytes())
                                red = sum(r > 100 and r > g * 1.35 and r > b * 1.35
                                          for r, g, b in zip(channels, channels, channels))
                            self.assertGreater(red, 100)
                            warm = server.call_tool("preview_frames", args)
                            self.assertEqual(warm["frames"][0]["sha256"], frame["sha256"])
                        finally:
                            server.close()
