"""Vectorized ink must match coverage, including partial alpha and late seeks."""
from contextlib import contextmanager
import copy
import shutil
import subprocess
from fractions import Fraction

import numpy as np
import pytest
from cutvoke.rendering.render import _filter_complex_file_option
from PIL import Image

from cutvoke.domain.model import AssetReference, Clip, Track
from cutvoke.domain.rational import Rational as R
from cutvoke.rendering.render import RenderService, _fx_mask_expr
from cutvoke.editing.service import EditService
from cutvoke.rendering.vfx_matte import coverage_frames, supports


@pytest.mark.skipif(not shutil.which('ffmpeg'), reason='FFmpeg required')
@pytest.mark.parametrize('curve', ['none', 'linear', 'minimum-jerk', 'inertia'])
@pytest.mark.parametrize('invert', [False, True])
def test_vectorized_field_matches_original_expression(tmp_path, curve, invert):
    params = dict(shape='ink', x=.68, y=.42, feather=.12, motion=curve,
                  motionStart=.125, motionDuration=.75, inkSeed=27, inkDetail=.85,
                  invert=invert)
    frames = np.array(list(coverage_frames(params, 160, 96, Fraction(24), 1.25)))
    graph = tmp_path/'reference.ffgraph'
    graph.write_text('[0:v]'+_fx_mask_expr(params)+'[v]', encoding='utf-8')
    result = subprocess.run(['ffmpeg', '-v', 'error', '-filter_complex_threads', '2',
                             '-f', 'lavfi', '-i', 'color=white:size=160x96:rate=24:duration=1.25',
                             _filter_complex_file_option('ffmpeg'), str(graph), '-map', '[v]',
                             '-pix_fmt', 'rgba', '-f', 'rawvideo', 'pipe:1'],
                            check=True, capture_output=True)
    original = np.frombuffer(result.stdout, np.uint8).reshape(-1,96,160,4)[:,:,:,3]
    assert np.max(np.abs(original.astype(float)-frames/257)) < 1.01


@pytest.mark.skipif(not shutil.which('ffmpeg'), reason='FFmpeg required')
def test_partial_alpha_window_parity_and_request_isolation(tmp_path):
    source=tmp_path/'source.png'
    Image.new('RGBA',(160,96),(90,180,230,128)).save(source)
    params=dict(shape='ink',x=.55,y=.4,feather=.14,motion='minimum-jerk',motionDuration=1.25)
    project=EditService().create_project('ink',width=160,height=96,fps=R.of(24))
    clip=Clip('c',AssetReference('a',str(source)),R.of(3),R.of(5),R.of(0),
              effects=[dict(effectId='cutvoke.fx.mask',params=params)])
    project.sequence.tracks=[Track('v','video',[clip])]
    before=copy.deepcopy(project.to_dict())
    class Reference(RenderService):
        @contextmanager
        def _raster_mask_sources(self, project, *args, **kwargs):
            yield project
    alphas=[]
    for index,renderer in enumerate([RenderService(),Reference()]):
        target=tmp_path/f'frame-{index}.png'
        renderer.extract_still(project,3.625,str(target),alpha=True)
        alphas.append(np.asarray(Image.open(target).convert('RGBA'))[:,:,3].astype(int))
    assert np.abs(alphas[0]-alphas[1]).max() <= 1
    assert 125 <= alphas[0].max() <= 129
    assert project.to_dict() == before
    renderer=RenderService()
    with renderer._raster_mask_sources(project) as snapshot:
        path=snapshot.sequence.tracks[0].clips[0].effects[0]['params']['_renderedInkMattePath']
        from pathlib import Path
        assert Path(path).is_file()
    assert not Path(path).exists()
    assert not supports(dict(params,motionToX=.1))
    # Matroska stores millisecond ticks. The movie source must be restored to
    # rational frame ticks or 24/29.97 fps coverage alternates one frame late.
    alpha_frames=[]
    clip.timeline_start=R.of(0)
    clip.timeline_end=R.of(2)
    for index,renderer in enumerate([RenderService(),Reference()]):
        target=tmp_path/f'frames-{index}.mov'
        renderer.render(project,str(target),alpha=True)
        decoded=subprocess.run(['ffmpeg','-v','error','-i',str(target),'-vf','alphaextract',
                                 '-pix_fmt','gray','-f','rawvideo','pipe:1'],
                                check=True,capture_output=True).stdout
        alpha_frames.append(np.frombuffer(decoded,np.uint8).astype(int))
    assert np.abs(alpha_frames[0]-alpha_frames[1]).max() <= 2


@pytest.mark.skipif(not shutil.which('ffmpeg'), reason='FFmpeg required')
@pytest.mark.parametrize('fps', [R.of(24), R.of(30000, 1001)])
@pytest.mark.parametrize('same_clock', [False, True])
def test_bounded_ink_reuse_requires_same_effect_clock(tmp_path, fps, same_clock):
    """Different authored starts can produce identical bounded clip durations."""
    from pathlib import Path

    params = dict(shape='ink', x=.5, y=.5, feather=.14, motion='linear',
                  motionDuration=1.5)
    project = EditService().create_project('ink', width=160, height=96, fps=fps)
    later_start = R.of(1) if fps == R.of(24) else R.of(1001, 1000)
    at = float((R.of(30) if fps == R.of(24) else R.of(37)).to_fraction() / fps.to_fraction())
    for index, (name, color) in enumerate([('red', (255, 0, 0, 255)),
                                           ('green', (0, 255, 0, 255))]):
        source = tmp_path / f'{name}.png'
        Image.new('RGBA', (160, 96), color).save(source)
        start = later_start if index or same_clock else R.of(0)
        clip = Clip(name, AssetReference(name, str(source)), start, R.of(3), R.of(0),
                    effects=[dict(effectId='cutvoke.fx.mask', params=copy.deepcopy(params))])
        project.sequence.tracks.append(Track(name, 'video', [clip]))

    before = copy.deepcopy(project.to_dict())

    class Witness(RenderService):
        @contextmanager
        def _raster_mask_sources(self, project, *args, **kwargs):
            with super()._raster_mask_sources(project, *args, **kwargs) as prepared:
                clips = [c for t in prepared.sequence.tracks for c in t.clips]
                assert len(clips) == 2 and clips[0].duration == clips[1].duration
                offsets = [self._render_ctx.clip_clocks[c.id][0] for c in clips]
                assert (offsets[0] == offsets[1]) == same_clock
                self.paths = [Path(c.effects[0]['params']['_renderedInkMattePath']) for c in clips]
                assert all(path.is_file() for path in self.paths)
                yield prepared

    class Reference(RenderService):
        @contextmanager
        def _raster_mask_sources(self, project, *args, **kwargs):
            yield project

    actual, reference = Witness(gpu_effects=False), Reference(gpu_effects=False)
    pixels = []
    for name, renderer in [('actual', actual), ('reference', reference)]:
        target = tmp_path / f'{name}.png'
        renderer.extract_frame(project, at, str(target), alpha=True)
        with Image.open(target) as image:
            pixels.append(np.asarray(image.convert('RGBA')).astype(int))
    # On different clocks the early red layer has grown over the corners,
    # while the late green layer is still small. Comparing pictures also
    # protects against incorrectly reusing the right filename with wrong media.
    assert np.max(np.abs(pixels[0] - pixels[1])) <= 2
    if not same_clock:
        assert pixels[0][0, 0, 0] >= 250
        assert pixels[0][0, 0, 1] <= 5
    assert (actual.paths[0] == actual.paths[1]) == same_clock
    assert all(not path.exists() for path in actual.paths)

    # Playback uses an independently prepared bounded window. Test the real
    # encoded pixels as well, not merely the cache key or paused renderer.
    if not same_clock:
        frames = []
        duration = float(R.of(6).to_fraction() / fps.to_fraction())
        for name, renderer in [('actual', actual), ('reference', reference)]:
            target = tmp_path / f'{name}-preview.mp4'
            renderer.render_preview_window(project, str(target), at, duration)
            data = subprocess.check_output(['ffmpeg', '-v', 'error', '-i', str(target),
                                            '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'],
                                           timeout=30)
            frames.append(np.frombuffer(data, np.uint8).reshape(-1, 96, 160, 3).astype(int))
        assert frames[0].shape == frames[1].shape == (6, 96, 160, 3)
        assert np.abs(frames[0] - frames[1]).mean() < 3
        # Reject a cloned penultimate frame even if its error were masked by
        # averaging across a longer window.
        assert np.abs(frames[0][-1] - frames[0][-2]).mean() > 5
        assert frames[0][0, 0, 0, 0] >= 240 and frames[0][0, 0, 0, 1] <= 15
        assert actual.paths[0] != actual.paths[1]
        assert all(not path.exists() for path in actual.paths)
    assert project.to_dict() == before


@pytest.mark.skipif(not shutil.which('ffmpeg'), reason='FFmpeg required')
@pytest.mark.parametrize('fps', [R.of(24), R.of(30000, 1001)])
def test_ink_alpha_export_preserves_final_authored_sample(tmp_path, fps):
    """A moving matte's true last frame must not be replaced by its predecessor."""
    source = tmp_path / 'source.png'
    Image.new('RGBA', (160, 96), (90, 180, 230, 128)).save(source)
    params = dict(shape='ink', x=.5, y=.5, feather=.14, motion='linear',
                  motionDuration=1.5)
    project = EditService().create_project('ink-end', width=160, height=96, fps=fps)
    duration = R.of(12) / fps
    clip = Clip('c', AssetReference('a', str(source)), R.of(0), duration, R.of(0),
                effects=[dict(effectId='cutvoke.fx.mask', params=params)])
    project.sequence.tracks = [Track('v', 'video', [clip])]
    before = copy.deepcopy(project.to_dict())

    class Reference(RenderService):
        @contextmanager
        def _raster_mask_sources(self, project, *args, **kwargs):
            yield project

    frames = []
    for name, renderer in [('actual', RenderService(gpu_effects=False)),
                           ('reference', Reference(gpu_effects=False))]:
        target = tmp_path / f'{name}.mov'
        renderer.render(project, str(target), alpha=True)
        data = subprocess.check_output(['ffmpeg', '-v', 'error', '-i', str(target),
                                        '-vf', 'alphaextract', '-pix_fmt', 'gray',
                                        '-f', 'rawvideo', 'pipe:1'], timeout=30)
        frames.append(np.frombuffer(data, np.uint8).reshape(-1, 96, 160).astype(int))
    assert frames[0].shape == frames[1].shape == (12, 96, 160)
    # The reference has observable movement between its final two samples.
    assert np.max(np.abs(frames[1][-1] - frames[1][-2])) >= 16
    assert np.max(np.abs(frames[0] - frames[1])) <= 2
    assert project.to_dict() == before
