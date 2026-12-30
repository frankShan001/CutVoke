"""Real export and byte parity for narrow transparent PNG window recovery."""
from contextlib import closing
import copy
from pathlib import Path
import sqlite3
import subprocess
import threading
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from PIL import Image
from cutvoke.domain.keyframes import Keyframe
from cutvoke.domain.rational import Rational
from cutvoke.rendering.render import RenderService
from cutvoke.rendering.window_cache import WindowCache


def decode(path, *options):
    return subprocess.run(
        ['ffmpeg', '-v', 'error', '-nostdin', '-i', str(path), *options, 'pipe:1'],
        check=True, capture_output=True,
    ).stdout


class AlphaSelectiveRecoveryTests(unittest.TestCase):
    def exercise(self, cpus, *, png=True):
        from tests.rendering.test_window_cache import RealRecovery

        with TemporaryDirectory() as tmp, patch('os.cpu_count', return_value=cpus):
            root = Path(tmp)
            project = RealRecovery().project(root)
            # Preserve genuinely transparent, partially covered and opaque
            # pixels. The late edit must change alpha, not just RGB metadata.
            image = Image.new('RGBA', (64, 48), (0, 0, 0, 0))
            image.paste((219, 64, 40, 128), (16, 0, 40, 48))
            image.paste((29, 153, 211, 255), (40, 0, 64, 48))
            source = root / ('source.png' if png else 'source.tiff')
            image.save(source)
            for clip in project.sequence.tracks[0].clips:
                clip.asset_ref.source_path = str(source)
            edited = copy.deepcopy(project)
            edited.sequence.tracks[0].clips[-1].keyframes['opacity'] = [
                Keyframe('late-opacity', Rational.of(0), .5),
            ]
            cold_dir = root / 'cold'
            cold_dir.mkdir()
            frame_size = 64 * 48 * 4
            frame_count = 234
            cache = WindowCache(root / '.cutvoke-render-cache')

            def export(document, destination, expected, *, alpha=True):
                renderer = RenderService(gpu_effects=False)
                renderer.gpu_acceleration = False
                seen = set()
                guard = threading.Lock()
                original_restore = WindowCache.restore
                def restore(cache, key, path):
                    with guard:
                        seen.add(threading.get_ident())
                    return original_restore(cache, key, path)
                with patch.object(WindowCache, 'restore', restore), \
                     patch.object(renderer, '_render_continuous_audio',
                                  wraps=renderer._render_continuous_audio) as audio, \
                     patch.object(renderer, '_verify_window_seams',
                                  wraps=renderer._verify_window_seams) as seams:
                    result = renderer.render(document, str(destination), alpha=alpha, quality='high')
                self.assertEqual(result['renderStrategy'], 'lossless-windows')
                self.assertEqual(result['windowCount'], 3)
                self.assertEqual(len(seen), 2 if cpus == 16 else 1)
                self.assertEqual(result['reusedWindowCount'], expected)
                self.assertEqual(result['has_alpha'], alpha)
                self.assertTrue(result['has_audio'])
                self.assertEqual(result['videoVerification']['status'], 'passed')
                self.assertEqual(len(result['videoVerification']['boundaries']), 2)
                self.assertEqual(result['audioVerification']['status'], 'passed')
                self.assertEqual(audio.call_count, 1)
                self.assertEqual(seams.call_count, 1)
                if not alpha:
                    return None
                rgba = decode(destination, '-an', '-pix_fmt', 'rgba', '-f', 'rawvideo')
                pcm = decode(destination, '-vn', '-f', 'f32le', '-acodec', 'pcm_f32le')
                self.assertEqual(len(rgba), frame_count * frame_size)
                self.assertTrue(pcm)
                return rgba, pcm

            # Opaque and alpha requests deliberately share one cache directory.
            # A transparent request may not restore any opaque key.
            export(project, root / 'opaque.mp4', 0, alpha=False)
            with closing(sqlite3.connect(cache.database)) as db:
                opaque_keys = set(row[0] for row in db.execute('SELECT key FROM windows'))
            self.assertEqual(len(opaque_keys), 3)
            baseline = export(project, root / 'base.mov', 0)
            with closing(sqlite3.connect(cache.database)) as db:
                alpha_keys = set(row[0] for row in db.execute('SELECT key FROM windows')) - opaque_keys
            self.assertEqual(len(alpha_keys), 3)
            selective = export(edited, root / 'edited.mov', 2 if png else 0)
            warm = export(edited, root / 'warm.mov', 3)
            cold = export(edited, cold_dir / 'reference.mov', 0)
            self.assertEqual(selective, cold)
            self.assertEqual(warm, cold)
            self.assertEqual(baseline[1], cold[1])
            self.assertEqual(baseline[0][:225 * frame_size], cold[0][:225 * frame_size])
            self.assertNotEqual(baseline[0][225 * frame_size:], cold[0][225 * frame_size:])

            def coverage(media, frame, x):
                return media[0][(frame * 48 * 64 + 24 * 64 + x) * 4 + 3]

            for frame in (12, 132, 224):
                self.assertLess(coverage(cold, frame, 4), 10)
                self.assertTrue(100 <= coverage(cold, frame, 28) <= 155)
                self.assertGreater(coverage(cold, frame, 52), 240)
            self.assertLess(coverage(cold, 230, 4), 10)
            self.assertTrue(45 <= coverage(cold, 230, 28) <= 85)
            self.assertTrue(100 <= coverage(cold, 230, 52) <= 155)
            self.assertGreater(coverage(baseline, 230, 52), 240)

    def test_single_worker(self):
        self.exercise(1)

    def test_two_workers(self):
        self.exercise(16)

    def test_other_alpha_image_keeps_full_snapshot_recovery(self):
        self.exercise(1, png=False)


if __name__ == '__main__':
    unittest.main()
