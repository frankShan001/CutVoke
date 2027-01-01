"""Recovery must skip work, not verification, audio mixing or source identity."""
import copy
from contextlib import closing
from concurrent.futures import ThreadPoolExecutor, TimeoutError as FutureTimeoutError
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

from PIL import Image
from cutvoke.domain.model import AssetReference, Clip, Track, Caption
from cutvoke.domain.keyframes import Keyframe
from cutvoke.domain.invariants import validate_project
from cutvoke.domain.rational import Rational
from cutvoke.editing.service import EditService
from cutvoke.rendering.render import RenderService, RenderError, RenderCancelled
from cutvoke.rendering.window_cache import WindowCache, recovery_session, simple_snapshot


def r(value):
    return Rational.from_float(value)


class CacheStorage(unittest.TestCase):
    def test_bounded_concurrent_atomic_blobs_and_corruption(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cache = WindowCache(root / 'cache')
            cache.MAX_BYTES = 64
            cache.MAX_ENTRIES = 3
            source = root / 'window'; source.write_bytes(b'x' * 20)
            with ThreadPoolExecutor(max_workers=4) as pool:
                list(pool.map(lambda n: cache.publish(str(n), source), range(12)))
            with closing(sqlite3.connect(cache.database)) as db, db:
                count, size = db.execute('SELECT count(*),sum(length(data)) FROM windows').fetchone()
                self.assertLessEqual(count, 3); self.assertLessEqual(size, 64)
                key = db.execute('SELECT key FROM windows LIMIT 1').fetchone()[0]
            target = root / 'private'
            self.assertTrue(cache.restore(key, target))
            cache.publish('other', source)
            self.assertEqual(target.read_bytes(), b'x' * 20)
            with closing(sqlite3.connect(cache.database)) as db, db:
                db.execute('UPDATE windows SET data=?', (b'broken',))
            self.assertFalse(cache.restore('other', target))
            source.write_bytes(b'x' * 65)
            self.assertFalse(cache.publish('oversize', source))

    def test_verified_copy_is_a_hit_when_another_writer_blocks_the_recency_touch(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cache = WindowCache(root / 'cache')
            source, target = root / 'seed', root / 'request-owned'
            payload = b'cached video blob'
            source.write_bytes(payload)
            self.assertTrue(cache.publish('key', source))
            write_bytes = Path.write_bytes
            with closing(sqlite3.connect(cache.database)) as writer:
                with writer:
                    writer.execute("UPDATE windows SET used=1 WHERE key='key'")

                def copy_then_lock(path, data):
                    self.assertEqual((path, data), (target, payload))
                    copied = write_bytes(path, data)
                    writer.execute('BEGIN IMMEDIATE')
                    return copied

                with patch.object(Path, 'write_bytes', copy_then_lock):
                    try:
                        hit = cache.restore('key', target)
                        self.assertTrue(writer.in_transaction)
                        cache.touch(['key'])  # Deferred advisory recency must also fail open.
                    finally:
                        writer.rollback()
                self.assertTrue(hit)
                self.assertEqual(target.read_bytes(), payload)
                # The lock must really have blocked the touch.
                self.assertEqual(writer.execute(
                    "SELECT used FROM windows WHERE key='key'").fetchone(), (1.,))

    def test_parallel_hits_do_not_create_an_advisory_writer_until_workers_join(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cache = WindowCache(root / 'cache')
            cache.MAX_ENTRIES = 2
            first, second = root / 'first-source', root / 'second-source'
            first.write_bytes(b'first completed window')
            second.write_bytes(b'second completed window')
            self.assertTrue(cache.publish('first', first))
            self.assertTrue(cache.publish('second', second))
            with closing(sqlite3.connect(cache.database)) as db, db:
                db.execute("UPDATE windows SET used=1 WHERE key='first'")
                db.execute("UPDATE windows SET used=2 WHERE key='second'")
            ready, release = threading.Event(), threading.Event()
            real_connect = sqlite3.connect

            class SlowAdvisoryWriter(sqlite3.Connection):
                def execute(self, sql, parameters=(), /):
                    if sql.startswith('UPDATE windows SET used=') and parameters[-1] == 'first':
                        # Real SQLite exclusive lock fault-injection models a
                        # delayed recency transaction, not an on-disk filter error.
                        super().execute('BEGIN EXCLUSIVE')
                        result = super().execute(sql, parameters)
                        ready.set()
                        if not release.wait(5):
                            raise RuntimeError('test did not release advisory writer')
                        return result
                    return super().execute(sql, parameters)

            def connection(*args, **kwargs):
                return real_connect(*args, **kwargs, factory=SlowAdvisoryWriter)

            def worker():
                try:
                    return cache.restore('first', root / 'first-copy')
                finally:
                    ready.set()  # Read-only restore finishes without acquiring the lock.

            with patch.object(sqlite3, 'connect', connection), ThreadPoolExecutor(max_workers=1) as pool:
                future = pool.submit(worker)
                try:
                    self.assertTrue(ready.wait(3))
                    second_hit = cache.restore('second', root / 'second-copy')
                finally:
                    release.set()
                self.assertTrue(future.result(timeout=3))
            self.assertTrue(second_hit, 'An advisory recency write must not block a sibling lookup')
            self.assertEqual((root / 'first-copy').read_bytes(), first.read_bytes())
            self.assertEqual((root / 'second-copy').read_bytes(), second.read_bytes())
            with closing(real_connect(cache.database)) as db:
                self.assertEqual(dict(db.execute('SELECT key,used FROM windows')), {'first': 1., 'second': 2.})
            # Recency remains useful after all readers have joined. Missing
            # and duplicate keys cannot add rows or rewrite the media blobs.
            cache.touch(['first', 'missing', 'first'])
            with closing(real_connect(cache.database)) as db:
                values = dict(db.execute('SELECT key,used FROM windows'))
                self.assertEqual(set(values), {'first', 'second'})
                self.assertGreater(values['first'], 2.)
                self.assertEqual(values['second'], 2.)
            self.assertTrue(cache.publish('third', second))
            with closing(real_connect(cache.database)) as db:
                self.assertEqual(set(row[0] for row in db.execute('SELECT key FROM windows')), {'first', 'third'})

    def test_intra_request_publish_does_not_starve_sibling_cache_operations(self):
        # Every request owns one WindowCache shared by at most two render workers.
        # A slow real SQLite write may outlive the DB busy timeout: it must not
        # drop the other worker's completed window or committed lookup.
        for operation in ('publish', 'restore'):
            with self.subTest(operation=operation), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                cache = WindowCache(root / 'cache')
                seed, first, second = root / 'seed', root / 'first', root / 'second'
                seed.write_bytes(b'seed frame')
                first.write_bytes(b'first frame')
                second.write_bytes(b'second frame')
                self.assertTrue(cache.publish('seed', seed))
                locked, sibling_started, release = (threading.Event() for _ in range(3))
                real_connect = sqlite3.connect
                worker = threading.local()

                class SlowPublication(sqlite3.Connection):
                    def execute(self, sql, parameters=(), /):
                        if sql == 'BEGIN IMMEDIATE' and getattr(worker, 'hold', False):
                            result = super().execute('BEGIN EXCLUSIVE')
                            locked.set()
                            if not release.wait(5):
                                raise RuntimeError('test did not release publication')
                            return result
                        return super().execute(sql, parameters)

                def connect(*args, **kwargs):
                    return real_connect(*args, **kwargs, factory=SlowPublication)

                def publish_first():
                    worker.hold = True
                    return cache.publish('first', first)

                def sibling():
                    sibling_started.set()
                    if operation == 'publish':
                        return cache.publish('second', second)
                    return cache.restore('seed', root / 'copy')

                with patch.object(sqlite3, 'connect', connect), ThreadPoolExecutor(max_workers=2) as pool:
                    first_result = pool.submit(publish_first)
                    try:
                        self.assertTrue(locked.wait(3))
                        sibling_result = pool.submit(sibling)
                        self.assertTrue(sibling_started.wait(3))
                        try:
                            # The real connection timeout is 250ms, not one second.
                            sibling_result.result(timeout=1)
                        except FutureTimeoutError:
                            pass  # Local serialization waits for the known worker.
                    finally:
                        release.set()
                    self.assertTrue(first_result.result(timeout=3))
                    self.assertTrue(sibling_result.result(timeout=3),
                                    'A sibling cache operation must survive an own-request write')
                self.assertTrue(cache.restore('first', root / 'first-copy'))
                self.assertEqual((root / 'first-copy').read_bytes(), first.read_bytes())
                if operation == 'publish':
                    self.assertTrue(cache.restore('second', root / 'second-copy'))
                    self.assertEqual((root / 'second-copy').read_bytes(), second.read_bytes())
                else:
                    self.assertEqual((root / 'copy').read_bytes(), seed.read_bytes())

    def test_restore_can_read_committed_blob_while_another_writer_has_reserved_lock(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cache = WindowCache(root / 'cache')
            source, target = root / 'source', root / 'private'
            payload = b'committed window'
            source.write_bytes(payload)
            self.assertTrue(cache.publish('key', source))
            with closing(sqlite3.connect(cache.database)) as writer:
                writer.execute('BEGIN IMMEDIATE')
                writer.execute("UPDATE windows SET data=? WHERE key='key'", (b'uncommitted',))
                try:
                    self.assertTrue(cache.restore('key', target))
                    self.assertTrue(writer.in_transaction)
                    self.assertEqual(target.read_bytes(), payload)
                finally:
                    writer.rollback()

    def test_restore_requires_successful_lookup_and_complete_destination_write(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cache = WindowCache(root / 'cache')
            source, target = root / 'seed', root / 'request-owned'
            source.write_bytes(b'cached video blob')
            self.assertTrue(cache.publish('key', source))
            with closing(sqlite3.connect(cache.database)) as writer:
                writer.execute('BEGIN EXCLUSIVE')
                try:
                    self.assertFalse(cache.restore('key', target))
                    self.assertFalse(target.exists())
                finally:
                    writer.rollback()

            write_bytes = Path.write_bytes
            with patch.object(Path, 'write_bytes', lambda path, data: write_bytes(path, data[:4])):
                self.assertFalse(cache.restore('key', target))
            self.assertEqual(target.read_bytes(), b'cach')
            target.unlink()
            target.mkdir()
            self.assertFalse(cache.restore('key', target))

    def test_malformed_sqlite_payload_types_are_misses(self):
        with tempfile.TemporaryDirectory() as tmp:
            cache = WindowCache(tmp)
            source = Path(tmp) / 'source'; source.write_bytes(b'valid media')
            self.assertTrue(cache.publish('key', source))
            for data, digest in [('bad text payload', 'abc'), (12, 'abc'), (b'bytes', 12)]:
                with self.subTest(data=data, digest=digest):
                    with closing(sqlite3.connect(cache.database)) as db, db:
                        db.execute('UPDATE windows SET data=?,digest=?', (data, digest))
                    self.assertFalse(cache.restore('key', Path(tmp) / 'private'))

    def test_malformed_eviction_metadata_cannot_stall_publication(self):
        # Isolate the regression: the old implementation loops forever rather
        # than raising, so a bounded child process must catch that failure.
        for ignore_delete in (False, True):
            with self.subTest(ignore_delete=ignore_delete), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                cache = WindowCache(root / 'cache')
                source = root / 'source'
                source.write_bytes(b'encoded')
                self.assertTrue(cache.publish('initial', source))
                with closing(sqlite3.connect(cache.database)) as db, db:
                    db.execute('DELETE FROM windows')
                    db.executemany('INSERT INTO windows VALUES (NULL,?,?,?)',
                                   [(b'x', 'invalid', 0)] * cache.MAX_ENTRIES)
                    if ignore_delete:
                        db.execute('CREATE TRIGGER prevent_eviction BEFORE DELETE ON windows '
                                   'BEGIN SELECT RAISE(IGNORE); END')
                code = ('from cutvoke.rendering.window_cache import WindowCache; import sys; '
                        'print(WindowCache(sys.argv[1]).publish("new", sys.argv[2]))')
                completed = subprocess.run([sys.executable, '-c', code,
                                            str(cache.database.parent), str(source)],
                                           capture_output=True, text=True, check=True, timeout=5)
                self.assertEqual(completed.stdout.strip(), str(not ignore_delete))
                with closing(sqlite3.connect(cache.database)) as db, db:
                    self.assertLessEqual(db.execute('SELECT count(*) FROM windows').fetchone()[0],
                                         cache.MAX_ENTRIES)
                if not ignore_delete:
                    self.assertTrue(cache.restore('new', root / 'restored'))
                    self.assertEqual((root / 'restored').read_bytes(), b'encoded')

    def test_unavailable_or_invalid_database_is_disposable(self):
        with tempfile.TemporaryDirectory() as tmp:
            empty = WindowCache(Path(tmp) / 'absent')
            empty.touch([])
            empty.touch(['missing'])
            self.assertFalse(empty.database.parent.exists())
            cache = WindowCache(tmp)
            cache.database.write_bytes(b'not sqlite')
            source = Path(tmp) / 'source'; source.write_bytes(b'encoded')
            self.assertFalse(cache.publish('a', source))
            self.assertFalse(cache.restore('a', Path(tmp) / 'dest'))
            cache.touch(['a'])
            self.assertEqual(cache.database.read_bytes(), b'not sqlite')

    def test_symlink_database_or_directory_never_changes_target(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            other = root / 'user-data'; other.mkdir()
            original = other / 'windows.sqlite3'; original.write_bytes(b'user data')
            source = root / 'encoded'; source.write_bytes(b'video')
            linked_dir = root / 'linked'
            try:
                linked_dir.symlink_to(other, target_is_directory=True)
            except OSError:
                self.skipTest('symlinks not available for this account')
            self.assertFalse(WindowCache(linked_dir).publish('x', source))
            cache = WindowCache(root / 'normal'); cache.database.parent.mkdir()
            cache.database.symlink_to(original)
            self.assertFalse(cache.publish('x', source))
            self.assertFalse(cache.restore('x', root / 'target'))
            self.assertEqual(original.read_bytes(), b'user data')


class RealRecovery(unittest.TestCase):
    def project(self, root):
        image = root / 'source.png'
        Image.new('RGB', (64, 48), 'red').save(image)
        audio = root / 'tone.wav'
        subprocess.run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i',
                        'sine=frequency=440:sample_rate=48000:duration=19', '-y', str(audio)], check=True)
        project = EditService().create_project('recovery', width=64, height=48)
        project.sequence.fps = Rational.of(12)
        clips = [Clip(str(n), AssetReference('image', str(image)), r(n*.75), r((n+1)*.75), r(0))
                 for n in range(26)]
        tone = Clip('tone', AssetReference('audio', str(audio)), r(0), r(19.5), r(0))
        tone.fade_in = r(1); tone.fade_out = r(1)
        project.sequence.tracks = [Track('v', 'video', clips), Track('a', 'audio', [tone])]
        return project

    def test_failure_resume_matches_cold_frames_audio_and_still_verifies(self):
        class FailSecond(RenderService):
            def _run_ffmpeg(self, *args, **kwargs):
                if kwargs.get('lossless') and Path(args[3]).name == 'window-000000096.mkv':
                    raise RenderError('injected interruption')
                return super()._run_ffmpeg(*args, **kwargs)
        with tempfile.TemporaryDirectory() as tmp, patch('os.cpu_count', return_value=1):
            root = Path(tmp); project = self.project(root)
            target = root / 'resumed.mp4'
            with self.assertRaisesRegex(RenderError, 'injected'):
                FailSecond(gpu_effects=False).render(project, str(target))
            self.assertFalse(target.exists())
            self.assertFalse(list(root.glob('cutvoke-export-windows-*')))
            renderer = RenderService(gpu_effects=False)
            with patch.object(renderer, '_render_continuous_audio', wraps=renderer._render_continuous_audio) as audio, \
                    patch.object(renderer, '_verify_window_seams', wraps=renderer._verify_window_seams) as seams:
                resumed = renderer.render(project, str(target))
                self.assertEqual(audio.call_count, 1); self.assertEqual(seams.call_count, 1)
            # Executor may finish already-queued windows after one worker fails.
            self.assertEqual(resumed['reusedWindowCount'], 2)
            cold_dir = root / 'cold'; cold_dir.mkdir()
            cold = cold_dir / 'cold.mp4'
            result = RenderService(gpu_effects=False).render(project, str(cold))
            self.assertEqual(result['reusedWindowCount'], 0)
            for options in (['-an', '-f', 'rawvideo', '-pix_fmt', 'rgb24'],
                            ['-vn', '-f', 'f32le', '-acodec', 'pcm_f32le']):
                def decode(path):
                    return subprocess.run(['ffmpeg', '-v', 'error', '-i', str(path), *options, 'pipe:1'],
                                          check=True, capture_output=True).stdout
                self.assertEqual(decode(target), decode(cold))
            self.assertIsNotNone(resumed['audioVerification'])
            # A new renderer instance simulates process restart; all windows hit.
            warm = RenderService(gpu_effects=False).render(project, str(root / 'warm.mp4'))
            self.assertEqual(warm['reusedWindowCount'], 3)
            Image.new('RGB', (64, 48), 'blue').save(root / 'source.png')
            changed = renderer.render(project, str(root / 'changed.mp4'))
            self.assertEqual(changed['reusedWindowCount'], 0)

    def test_snapshot_edit_invalidates_then_warm_matches_independent_cold(self):
        """Legacy full-snapshot fallback still invalidates all windows after an edit."""
        with tempfile.TemporaryDirectory() as tmp, patch('os.cpu_count', return_value=1), \
                patch('cutvoke.rendering.compiled_window_identity.admit_window', return_value=None):
            root = Path(tmp)
            project = self.project(root)
            changed = copy.deepcopy(project)
            late_clip = changed.sequence.tracks[0].clips[-1]
            self.assertGreaterEqual(late_clip.timeline_start.to_fraction(), 16)
            late_clip.keyframes['opacity'] = [Keyframe('late-opacity', r(0), .5)]
            for document in (project, changed):
                validation = validate_project(document)
                self.assertTrue(validation.structurally_valid, validation.to_dict())
                self.assertTrue(validation.renderable, validation.to_dict())
                self.assertIsNotNone(simple_snapshot(document))

            def export(document, path, expected_reused):
                renderer = RenderService(gpu_effects=False)
                with patch.object(renderer, '_render_in_windows', wraps=renderer._render_in_windows) as windows, \
                        patch.object(renderer, '_render_continuous_audio', wraps=renderer._render_continuous_audio) as audio, \
                        patch.object(renderer, '_verify_window_seams', wraps=renderer._verify_window_seams) as seams:
                    result = renderer.render(document, str(path))
                self.assertEqual(windows.call_count, 1)
                self.assertEqual(audio.call_count, 1)
                self.assertEqual(seams.call_count, 1)
                self.assertEqual(result['renderStrategy'], 'lossless-windows')
                self.assertEqual(result['windowCount'], 3)
                self.assertEqual(result['reusedWindowCount'], expected_reused)
                self.assertIsNotNone(result['audioVerification'])

            baseline, edited, warm = (root / name for name in ('baseline.mp4', 'edited.mp4', 'warm.mp4'))
            cold_dir = root / 'independent-cold'
            cold_dir.mkdir()
            cold = cold_dir / 'cold.mp4'
            export(project, baseline, 0)
            # The changed node lies outside the first two eight-second windows.
            # Full-snapshot recovery must not reuse those windows either.
            export(changed, edited, 0)
            export(changed, warm, 3)
            export(changed, cold, 0)
            for kind, options in (
                    ('video', ['-an', '-f', 'rawvideo', '-pix_fmt', 'rgb24']),
                    ('audio', ['-vn', '-f', 'f32le', '-acodec', 'pcm_f32le'])):
                with self.subTest(kind=kind):
                    def decode(path):
                        return subprocess.run(['ffmpeg', '-v', 'error', '-i', str(path), *options, 'pipe:1'],
                                              check=True, capture_output=True).stdout
                    reference = decode(cold)
                    self.assertTrue(reference)
                    self.assertEqual(decode(edited), reference)
                    self.assertEqual(decode(warm), reference)
                    if kind == 'video':
                        self.assertNotEqual(decode(baseline), reference)
                    else:
                        self.assertEqual(decode(baseline), reference)
            self.assertFalse(list(root.glob('cutvoke-export-windows-*')))
            self.assertFalse(list(cold_dir.glob('cutvoke-export-windows-*')))

    def test_snapshot_cache_rejects_same_version_tool_replacement(self):
        # Exercise the full-snapshot key without requiring an executable
        # fixture or relying on platform-specific shell behavior.
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            paths = {command: root / command for command in ('ffmpeg', 'ffprobe')}
            for tool in paths.values():
                tool.write_bytes(b'old-binary')
            previous = root / 'previous-window'
            previous.write_bytes(b'old-window')
            with patch('cutvoke.rendering.window_cache.shutil.which',
                       side_effect=lambda command: str(paths[command])), \
                    patch('cutvoke.rendering.window_cache.subprocess.run') as version:
                version.return_value.stdout = b'same version'
                def session():
                    return recovery_session(root / 'cache', ({}, []), 'ffmpeg',
                                            [], ffprobe='ffprobe')

                old = session()
                old_key = old.key(0, 8)
                self.assertTrue(old.cache.publish(old_key, previous))
                warm = session()
                self.assertTrue(warm.cache.restore(warm.key(0, 8), root / 'warm'))

                for tool in paths.values():
                    with self.subTest(tool=tool.name):
                        before = session()
                        before_key = before.key(0, 8)
                        self.assertTrue(before.cache.publish(before_key, previous))
                        replacement = root / 'replacement'
                        replacement.write_bytes(b'new-binary')
                        replacement.replace(tool)
                        after = session()
                        self.assertFalse(before.unchanged())
                        self.assertNotEqual(before_key, after.key(0, 8))
                        self.assertFalse(after.cache.restore(after.key(0, 8), root / 'stale'))

    def test_identity_fallback_cancellation_and_changes(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp); project = self.project(root)
            snapshot = simple_snapshot(project)
            first = recovery_session(root, snapshot, 'ffmpeg', ['options'])
            self.assertIsNotNone(first)
            from cutvoke.rendering.window_cache import digest_file
            def changing_implementation(path, cancel=None):
                return None if Path(path).name == 'render.py' else digest_file(path, cancel)
            with patch('cutvoke.rendering.window_cache.digest_file', side_effect=changing_implementation):
                self.assertIsNone(recovery_session(root, snapshot, 'ffmpeg', ['options']))
            def changed_dependency(path, cancel=None):
                result = digest_file(path, cancel)
                return ('changed-domain', result[1]) if Path(path).name == 'keyframes.py' else result
            # A loaded process must not adopt a newly observed disk identity.
            # Isolate the simulated mismatch from other tests; a real process
            # keeps recovery disabled until it restarts.
            with patch('cutvoke.rendering.window_cache._BOOT_INVALIDATED', False), \
                    patch('cutvoke.rendering.window_cache.digest_file', side_effect=changed_dependency):
                self.assertIsNone(recovery_session(root, snapshot, 'ffmpeg', ['options']))
                self.assertFalse(first.unchanged())
            changed = copy.deepcopy(project); changed.sequence.width += 2
            second = recovery_session(root, simple_snapshot(changed), 'ffmpeg', ['options'])
            self.assertNotEqual(first.key(0, 8), second.key(0, 8))
            options = recovery_session(root, snapshot, 'ffmpeg', ['different-alpha'])
            self.assertNotEqual(first.key(0, 8), options.key(0, 8))
            cancelled = threading.Event(); cancelled.set()
            self.assertIsNone(recovery_session(root, snapshot, 'ffmpeg', [], cancelled))
            with patch('cutvoke.rendering.window_cache.ABI', 'future-abi'):
                future = recovery_session(root, snapshot, 'ffmpeg', ['options'])
            self.assertNotEqual(first.key(0, 8), future.key(0, 8))
            with patch('cutvoke.rendering.window_cache.subprocess.run') as run:
                run.return_value.stdout = b'changed FFmpeg build'
                future = recovery_session(root, snapshot, 'ffmpeg', ['options'])
            self.assertNotEqual(first.key(0, 8), future.key(0, 8))
            effect = copy.deepcopy(project)
            effect.sequence.tracks[0].clips[0].effects = [{'effectId': 'external.effect'}]
            self.assertIsNone(simple_snapshot(effect))
            project.sequence.captions = [Caption('c', 'no cached fonts', r(0), r(1))]
            self.assertIsNone(simple_snapshot(project))
            (root / 'source.png').write_bytes(b'changed')
            self.assertFalse(first.unchanged())

    def test_cancel_retains_only_completed_windows_then_resumes(self):
        cancel = threading.Event()
        class CancelSecond(RenderService):
            def _run_ffmpeg(self, *args, **kwargs):
                if kwargs.get('lossless') and Path(args[3]).name == 'window-000000096.mkv':
                    cancel.set()
                    raise RenderCancelled('injected cancellation')
                return super()._run_ffmpeg(*args, **kwargs)
        with tempfile.TemporaryDirectory() as tmp, patch('os.cpu_count', return_value=1):
            root = Path(tmp); project = self.project(root)
            target = root / 'cancelled.mp4'
            with self.assertRaises(RenderCancelled):
                CancelSecond(gpu_effects=False).render(project, str(target), cancel_event=cancel)
            self.assertFalse(target.exists())
            self.assertFalse(list(root.glob('cutvoke-export-windows-*')))
            result = RenderService(gpu_effects=False).render(project, str(target))
            self.assertEqual(result['reusedWindowCount'], 1)
            cancel.clear()
            class CancelHit(RenderService):
                def _verify(self, path, *args, **kwargs):
                    probe = super()._verify(path, *args, **kwargs)
                    if Path(path).name.startswith('window-'):
                        cancel.set()
                    return probe
            hit_renderer = CancelHit(gpu_effects=False)
            with patch.object(hit_renderer, '_run_ffmpeg', wraps=hit_renderer._run_ffmpeg) as encode:
                with self.assertRaises(RenderCancelled):
                    hit_renderer.render(project, str(root / 'cancel-hit.mp4'), cancel_event=cancel)
                self.assertFalse(any(call.kwargs.get('lossless') for call in encode.call_args_list))
            self.assertFalse((root / 'cancel-hit.mp4').exists())

    def test_fractional_range_and_cache_corruption_regenerates(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp); project = self.project(root)
            project.sequence.fps = Rational.of(30000, 1001)
            video = root / 'source-video.mp4'
            subprocess.run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i',
                            'testsrc2=size=64x48:rate=30000/1001:duration=2',
                            '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-y', str(video)], check=True)
            for clip in project.sequence.tracks[0].clips:
                clip.asset_ref.source_path = str(video)
                clip.source_start = r(.2)
            renderer = RenderService(gpu_effects=False)
            options = dict(output_start=.5, output_duration=17)
            cold = renderer.render(project, str(root / 'cold.mp4'), **options)
            warm = renderer.render(project, str(root / 'warm.mp4'), **options)
            self.assertEqual(cold['reusedWindowCount'], 0)
            self.assertEqual(warm['reusedWindowCount'], warm['windowCount'])
            def rgb(path):
                return subprocess.run(['ffmpeg', '-v', 'error', '-i', str(path), '-an',
                                       '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'],
                                      check=True, capture_output=True).stdout
            self.assertEqual(rgb(root / 'cold.mp4'), rgb(root / 'warm.mp4'))
            independent = root / 'independent'; independent.mkdir()
            reference = independent / 'cold.mp4'
            result = RenderService(gpu_effects=False).render(project, str(reference), **options)
            self.assertEqual(result['reusedWindowCount'], 0)
            self.assertEqual(rgb(root / 'warm.mp4'), rgb(reference))
            def pcm(path):
                return subprocess.run(['ffmpeg', '-v', 'error', '-i', str(path), '-vn',
                                       '-f', 'f32le', '-acodec', 'pcm_f32le', 'pipe:1'],
                                      check=True, capture_output=True).stdout
            self.assertEqual(pcm(root / 'cold.mp4'), pcm(reference))
            self.assertEqual(pcm(root / 'warm.mp4'), pcm(reference))
            cache = WindowCache(root / '.cutvoke-render-cache')
            with closing(sqlite3.connect(cache.database)) as db, db:
                db.execute('UPDATE windows SET data=?', (b'truncated',))
            repaired = renderer.render(project, str(root / 'repaired.mp4'), **options)
            self.assertEqual(repaired['reusedWindowCount'], 0)
            self.assertEqual(repaired['videoVerification'], warm['videoVerification'])

    def test_concurrent_exports_own_their_inputs(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp); project = self.project(root)
            def render(n):
                return RenderService(gpu_effects=False).render(project, str(root / f'{n}.mp4'))
            with ThreadPoolExecutor(max_workers=2) as pool:
                results = list(pool.map(render, range(2)))
            self.assertTrue(all(result['audioVerification'] for result in results))
            self.assertTrue((root / '0.mp4').exists() and (root / '1.mp4').exists())
            self.assertFalse(list(root.glob('cutvoke-export-windows-*')))

