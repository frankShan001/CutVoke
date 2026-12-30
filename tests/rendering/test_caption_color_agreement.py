"""A styled caption keeps its authored RGB, and preview and export agree on it."""
import subprocess

from PIL import Image

from cutvoke.domain.model import Caption
from cutvoke.domain.rational import Rational
from cutvoke.editing.service import EditService
from cutvoke.rendering.render import RenderService
from tests.rendering.test_text_titles import Actor, Command

AUTHORED = (255, 225, 74)


def _glyph(path):
    with Image.open(path) as image:
        colors = image.convert("RGB").getcolors(image.width * image.height)
    return max((count, color) for count, color in colors if color[0] > 200 and color[2] < 130)[1]


def test_caption_color_matches_between_preview_and_export(tmp_path):
    background = tmp_path / "background.png"
    Image.new("RGB", (640, 360), (20, 30, 60)).save(background)
    service = EditService()
    service.create_project("caption-color", width=640, height=360, fps=Rational.of(15))
    service.execute(Command(
        type="clip.insert", project_id="caption-color", command_id="background", expected_revision="0",
        actor=Actor("user", "test"),
        payload={"trackId": "video", "createTrackKind": "video", "sourcePath": str(background),
                 "timelineStart": Rational.of(0).to_json(), "timelineEnd": Rational.of(1).to_json()}))
    project = service.get_project("caption-color")
    project.sequence.captions = [Caption("caption", "HHHH", Rational.of(0), Rational.of(1),
                                         fontSize=200, color="#ffe14a", bold=True)]
    renderer = RenderService()
    preview, exported, frame = tmp_path / "preview.png", tmp_path / "export.mp4", tmp_path / "export.png"
    renderer.extract_frame(project, 0.5, str(preview))
    renderer.render(project, str(exported))
    subprocess.run([
        "ffmpeg", "-y", "-v", "error", "-ss", "0.5", "-i", str(exported), "-frames:v", "1",
        "-vf", "scale=in_color_matrix=bt709:in_range=tv,format=rgb24", str(frame),
    ], check=True, capture_output=True)
    shown, final = _glyph(preview), _glyph(frame)
    # The wrong TV.601 conversion moves red and green by 16 or more; 4:2:0 H.264 costs about 3.
    for actual in (shown, final):
        assert max(abs(a - b) for a, b in zip(actual, AUTHORED)) <= 6, (shown, final)
    assert max(abs(a - b) for a, b in zip(shown, final)) <= 6, (shown, final)
