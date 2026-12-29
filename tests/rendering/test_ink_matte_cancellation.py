"""Cancellation must interrupt the request-owned ink compressor, not just export."""
import os
import shutil
import signal
import subprocess
import sys
import threading
from fractions import Fraction
from pathlib import Path

import numpy as np
import pytest
from PIL import Image

from cutvoke.domain.model import AssetReference, Clip, Track
from cutvoke.domain.rational import Rational as R
from cutvoke.editing.service import EditService
from cutvoke.rendering.render import RenderCancelled, RenderService
from cutvoke.rendering.vfx_matte import coverage_frames, write_source
from cutvoke.storage.export_queue import ExportQueue
from cutvoke.storage.store import ProjectStore


PARAMS = dict(shape='ink', x=.5, y=.5, feather=.14, motion='linear', motionDuration=1.5)


class BlockedCompressor:
    """Fault-inject only the actual matte pipe; always rescue the old code."""
    def __init__(self, monkeypatch, *, real=False):
        self.entered = threading.Event()
        self.returned = threading.Event()
        self.closed = threading.Event()
        self.emergency = threading.Event()
        self.processes = []
        self.paths = []
        self.other_encoders = []
        original = subprocess.Popen
        witness = self

        class ObservedPipe:
            def __init__(self, pipe):
                self.pipe = pipe

            def write(self, data):
                witness.entered.set()
                try:
                    return self.pipe.write(data)
                finally:
                    witness.returned.set()

            def close(self):
                self.pipe.close()
                witness.closed.set()

            def __getattr__(self, name):
                return getattr(self.pipe, name)

        def spawn(command, *args, **kwargs):
            if 'rawvideo' in command and 'gray16le' in command and 'ffv1' in command:
                process = original(command if real else
                    [sys.executable, '-c', 'import time; time.sleep(60)'], *args, **kwargs)
                witness.processes.append(process)
                witness.paths.append(Path(command[-1]))
                process.stdin = ObservedPipe(process.stdin)
                if real:
                    os.kill(process.pid, signal.SIGSTOP)
                return process
            if '-filter_complex_threads' in command:
                witness.other_encoders.append(command)
            return original(command, *args, **kwargs)

        monkeypatch.setattr(subprocess, 'Popen', spawn)

    def await_block(self):
        assert self.entered.wait(15), 'matte compressor did not receive a frame'
        assert not self.returned.wait(.15), 'expected an actually blocked pipe write'

    def rescue(self):
        for process in self.processes:
            if process.poll() is None:
                self.emergency.set()
                process.kill()


def test_cancel_blocked_ink_compressor_pipe(tmp_path, monkeypatch):
    witness = BlockedCompressor(monkeypatch)
    cancel, done = threading.Event(), threading.Event()
    observations = []

    def request_cancel():
        try:
            witness.await_block()
            observations.append('blocked')
            cancel.set()
            if not done.wait(5):
                witness.rescue()
        except BaseException as exc:
            observations.append(exc)
            cancel.set()
            witness.rescue()

    controller = threading.Thread(target=request_cancel, daemon=True)
    controller.start()
    destination = tmp_path/'matte.mkv'
    try:
        with pytest.raises(Exception) as error:
            write_source(destination, PARAMS, 1024, 768, Fraction(24),
                         1/24, 'ffmpeg', cancel.is_set)
    finally:
        done.set()
        controller.join(timeout=20)
        witness.rescue()
    assert observations == ['blocked']
    assert not witness.emergency.is_set(), 'cancellation did not unblock the writer'
    assert isinstance(error.value, InterruptedError)
    assert len(witness.processes) == 1 and witness.processes[0].returncode is not None
    assert not destination.exists()


def test_cancel_ink_compressor_waiting_after_input_closed(tmp_path, monkeypatch):
    witness = BlockedCompressor(monkeypatch)
    cancel, done = threading.Event(), threading.Event()
    observations = []

    def request_cancel():
        try:
            # A single small frame fits in the pipe. The child never exits,
            # so cancellation must also interrupt the subsequent process wait.
            assert witness.closed.wait(15)
            observations.append('closed')
            cancel.set()
            if not done.wait(5):
                witness.rescue()
        except BaseException as exc:
            observations.append(exc)
            cancel.set()
            witness.rescue()

    controller = threading.Thread(target=request_cancel, daemon=True)
    controller.start()
    destination = tmp_path/'matte.mkv'
    try:
        with pytest.raises(Exception) as error:
            write_source(destination, PARAMS, 16, 16, Fraction(24),
                         1/24, 'ffmpeg', cancel.is_set)
    finally:
        done.set()
        controller.join(timeout=20)
        witness.rescue()
    assert observations == ['closed']
    assert not witness.emergency.is_set(), 'cancellation did not interrupt final compressor wait'
    assert isinstance(error.value, InterruptedError)
    assert len(witness.processes) == 1 and witness.processes[0].returncode is not None
    assert not destination.exists()


@pytest.mark.skipif(sys.platform != 'linux' or not shutil.which('ffmpeg'),
                    reason='requires real Linux FFmpeg and SIGSTOP')
def test_cancel_ink_preparation_releases_export_queue(tmp_path, monkeypatch):
    source = tmp_path/'source.png'
    Image.new('RGBA', (1024, 768), (90, 180, 230, 128)).save(source)
    store = ProjectStore(str(tmp_path/'projects.sqlite'))
    service = EditService(store)
    project = service.create_project('ink-cancel', width=1024, height=768, fps=R.of(24))
    clip = Clip('c', AssetReference('a', str(source)), R.of(0), R.of(1), R.of(0),
                effects=[dict(effectId='cutvoke.fx.mask', params=PARAMS)])
    project.sequence.tracks = [Track('v', 'video', [clip])]
    store.save(project)
    target = tmp_path/'existing.mp4'
    previous = b'prior export must remain untouched'
    target.write_bytes(previous)

    class ObservedRenderer(RenderService):
        cancelled = False

        def render(self, *args, **kwargs):
            try:
                return super().render(*args, **kwargs)
            except RenderCancelled:
                self.cancelled = True
                raise

    renderer = ObservedRenderer(gpu_effects=False)
    renderer.gpu_acceleration = False
    queue = ExportQueue(store, service, render_factory=lambda: renderer)
    witness = BlockedCompressor(monkeypatch, real=True)
    try:
        job = queue.submit(project, {'outPath': str(target), 'overwrite': True, 'quality': 'low'})
        witness.await_block()
        assert queue.cancel(job['jobId'])['cancelled']
        # Durable cancellation status alone does not prove the queue worker has
        # returned from its blocked prep; orderly shutdown must actually join.
        queue.shutdown(timeout=5)
        assert queue._worker is not None and not queue._worker.is_alive(), 'blocked export worker did not exit'
        assert renderer.cancelled
        assert not witness.emergency.is_set()
        assert queue.get(job['jobId'])['status'] == 'cancelled'
        assert not witness.other_encoders
        assert len(witness.paths) == 1 and not witness.paths[0].parent.exists()
        assert len(witness.processes) == 1 and witness.processes[0].returncode is not None
        assert target.read_bytes() == previous
        assert not list(tmp_path.glob('.cutvoke-video-*'))
    finally:
        witness.rescue()
        queue.shutdown(timeout=10)
        store.close()


@pytest.mark.skipif(not shutil.which('ffmpeg'), reason='FFmpeg required')
def test_ordinary_ink_compressor_retains_exact_coverage(tmp_path):
    path = tmp_path/'matte.mkv'
    fps = Fraction(24)
    cancel = threading.Event()
    write_source(path, PARAMS, 160, 96, fps, .25, 'ffmpeg', cancel.is_set)
    raw = subprocess.check_output(['ffmpeg', '-v', 'error', '-i', str(path),
        '-f', 'rawvideo', '-pix_fmt', 'gray16le', 'pipe:1'], timeout=15)
    expected = np.asarray(list(coverage_frames(PARAMS, 160, 96, fps, .25))).tobytes()
    assert raw == expected


def test_already_cancelled_ink_does_not_spawn(tmp_path, monkeypatch):
    def unexpected(*args, **kwargs):
        pytest.fail('precancelled matte started a compressor')
    monkeypatch.setattr(subprocess, 'Popen', unexpected)
    with pytest.raises(InterruptedError):
        write_source(tmp_path/'matte.mkv', PARAMS, 160, 96, Fraction(24),
                     .25, 'ffmpeg', lambda: True)


def test_uncancelled_compressor_failure_is_not_cancellation(tmp_path, monkeypatch):
    original = subprocess.Popen

    def failed(command, *args, **kwargs):
        return original([sys.executable, '-c', 'raise SystemExit(7)'], *args, **kwargs)

    monkeypatch.setattr(subprocess, 'Popen', failed)
    path = tmp_path/'matte.mkv'
    with pytest.raises((OSError, RuntimeError)) as error:
        write_source(path, PARAMS, 1024, 768, Fraction(24), .25, 'ffmpeg', lambda: False)
    assert not isinstance(error.value, InterruptedError)
    assert not path.exists()


def test_completed_compressor_does_not_wait_indefinitely_for_cancel_callback(tmp_path, monkeypatch):
    original = subprocess.Popen
    callback_entered, release_callback, finished = (threading.Event() for _ in range(3))
    worker, errors, outcomes = [], [], []
    processes = []

    class WaitForWatcher:
        def __init__(self, pipe):
            self.pipe = pipe

        def close(self):
            assert callback_entered.wait(5)
            self.pipe.close()

        def __getattr__(self, name):
            return getattr(self.pipe, name)

    def consumer(command, *args, **kwargs):
        child = original([sys.executable, '-c', 'import sys; sys.stdin.buffer.read()'], *args, **kwargs)
        child.stdin = WaitForWatcher(child.stdin)
        processes.append(child)
        return child

    def cancellation():
        if threading.current_thread() is worker[0]:
            return False
        callback_entered.set()
        release_callback.wait(10)
        return True

    def prepare():
        try:
            write_source(tmp_path/'matte.mkv', PARAMS, 16, 16, Fraction(24),
                         1/24, 'ffmpeg', cancellation)
            outcomes.append('completed')
        except BaseException as exc:
            errors.append(exc)
        finally:
            finished.set()

    monkeypatch.setattr(subprocess, 'Popen', consumer)
    worker.append(threading.Thread(target=prepare, daemon=True))
    worker[0].start()
    try:
        assert callback_entered.wait(5)
        assert finished.wait(3), 'completed compressor waited on blocked cancel callback'
        assert outcomes == ['completed'] and not errors
        assert len(processes) == 1 and processes[0].returncode == 0
    finally:
        release_callback.set()
        worker[0].join(timeout=5)
        for child in processes:
            if child.poll() is None:
                child.kill()
                child.wait(timeout=5)
