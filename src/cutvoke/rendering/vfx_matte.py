"""Vectorized ink coverage; transient lossless media, never project content."""
from __future__ import annotations

import contextlib
import math
import json
import subprocess
import tempfile
import threading
from fractions import Fraction
from pathlib import Path

import numpy as np

from cutvoke.rendering.mask_motion import progress


def regular_timestamps(ffprobe: str, source: str, start: float, duration: float, fps, *, exact_interval=False) -> bool:
    """Phone/VFR footage must retain its actual effect clock, even at equal AVG/R rates."""
    try:
        result = subprocess.run([
            ffprobe, '-v', 'error', '-select_streams', 'v:0', '-read_intervals',
            # A demuxer can seek to a much earlier keyframe. A relative end
            # counts from that keyframe and can stop before the requested start.
            (f'{start:.9f}%{start + duration + 1:.9f}' if exact_interval
             else f'{start:.9f}%+{duration + 1:.9f}'), '-show_frames',
            '-show_entries', 'frame=best_effort_timestamp_time:stream=time_base', '-of', 'json', source],
            check=True, capture_output=True, timeout=10)
        data = json.loads(result.stdout)
        times = [float(frame['best_effort_timestamp_time'])
                 for frame in data['frames']
                 if 'best_effort_timestamp_time' in frame]
        selected = [t for t in times if start-1e-6 <= t <= start+duration+1/float(fps)]
        # WebM commonly stores a 30fps clock in millisecond ticks: adjacent
        # steps alternate 33/34ms. Verify the whole frame lattice within that
        # quantization, rather than misclassifying it as variable frame rate.
        streams=data.get('streams', [])
        tick=float(Fraction(streams[0].get('time_base','0'))) if streams else 0.
        step=1/float(fps)
        if not math.isfinite(tick) or tick < 0 or tick >= step/4:
            return False
        tolerance=max(2e-6, tick+1e-6)
        return len(selected) >= 2 and all(
            abs(t-selected[0]-index*step) <= tolerance for index,t in enumerate(selected))
    except (OSError, TypeError, ValueError, ZeroDivisionError, KeyError, subprocess.SubprocessError):
        return False


def supports(params: dict) -> bool:
    # Moving/rotating geometry keeps the existing exact expression path. This
    # fast path covers ink growth with a fixed coordinate system only.
    return params.get('shape') == 'ink' and all(
        float(params.get('motion' + end + name, value)) == value
        for end in ('From', 'To')
        for name, value in [('X', 0), ('Y', 0), ('Rotation', 0), ('Scale', 1)])


def coverage_frames(params: dict, width: int, height: int, fps, duration: float, start_time=0.):
    """Same ink field/easing as geq, with trigonometry computed once per matte."""
    x = float(f"{max(0., min(1., float(params.get('x', .15)))):.6f}")
    y = float(f"{max(0., min(1., float(params.get('y', .15)))):.6f}")
    detail, seed = float(params.get('inkDetail', 1)), float(params.get('inkSeed', 17))
    rounded = lambda value: float(f'{value:.6f}')
    xx, yy = np.meshgrid(np.arange(width, dtype=float), np.arange(height, dtype=float))
    noise = (.50*np.sin(xx/width*rounded(23*detail)+rounded(seed))*
             np.sin(yy/height*rounded(19*detail)-rounded(seed)) +
             .25*np.sin((xx+yy)/width*rounded(57*detail))*
             np.cos((xx-yy)/height*rounded(41*detail)) +
             .125*np.sin(xx/width*rounded(113*detail)+yy/height*rounded(89*detail)+rounded(seed*2)))
    field = -np.sqrt(((xx/width-x)/.85)**2 + ((yy/height-y)/.85)**2) + noise*.25
    feather = max(rounded(max(0., min(.5, float(params.get('feather', .05))))), .015)
    start = float(f"{float(params.get('motionStart', 0)):.9f}")
    length = float(f"{max(.001, float(params.get('motionDuration', 1))):.9f}")
    curve = params.get('motion', 'none')
    for index in range(max(1, math.ceil(duration*float(fps)-1e-7))):
        q = 1. if curve == 'none' else progress(start_time+index/float(fps), start, length, curve,
                                               float(params.get('motionRamp', .25)))
        mask = np.zeros_like(field) if q <= 0 else np.ones_like(field) if q >= 1 else (
            np.clip((2*q+field)/feather, 0, 1))
        if params.get('invert', False):
            mask = 1-mask
        yield np.floor(mask*65535).astype('<u2')


def write_source(path: Path, params: dict, width: int, height: int, fps,
                 duration: float, ffmpeg: str, cancelled=None, *, start_time=0.):
    """Write a transient matte; cancellation predicates must be thread-safe and normally prompt."""
    if cancelled and cancelled():
        raise InterruptedError('matte preparation cancelled')
    command = [ffmpeg, '-v', 'error', '-y', '-nostdin', '-f', 'rawvideo',
               '-pixel_format', 'gray16le', '-video_size', f'{width}x{height}',
               '-framerate', str(fps), '-i', 'pipe:0', '-an', '-c:v', 'ffv1',
               '-level', '3', '-pix_fmt', 'gray16le', '-threads', '2', str(path)]
    with tempfile.TemporaryFile() as errors:
        process = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=errors)
        finished = threading.Event()
        interrupted = threading.Event()
        watcher = None

        def watch_cancel():
            # A frame can exceed the pipe capacity. The producer cannot reach
            # another cancel check while a compressor has stopped reading.
            # Killing this request-owned transient child wakes the blocked
            # write on both POSIX and Windows; the producer still owns cleanup.
            while not finished.wait(.05):
                if cancelled() and not finished.is_set():
                    interrupted.set()
                    with contextlib.suppress(OSError):
                        if process.poll() is None:
                            process.kill()
                    return

        try:
            if cancelled:
                watcher = threading.Thread(target=watch_cancel, daemon=True)
                watcher.start()
            for frame in coverage_frames(params, width, height, fps, duration, start_time):
                if interrupted.is_set() or (cancelled and cancelled()):
                    raise InterruptedError('matte preparation cancelled')
                process.stdin.write(frame.tobytes())
            process.stdin.close()
            result = process.wait(timeout=30)
            if interrupted.is_set() or (cancelled and cancelled()):
                raise InterruptedError('matte preparation cancelled')
            if result:
                errors.seek(0)
                raise RuntimeError(errors.read().decode('utf-8', 'replace')[-1000:])
        except BaseException as exc:
            if process.poll() is None:
                process.kill()
                process.wait(timeout=10)
            path.unlink(missing_ok=True)
            if isinstance(exc, OSError) and (interrupted.is_set() or (cancelled and cancelled())):
                raise InterruptedError('matte preparation cancelled') from exc
            raise
        finally:
            finished.set()
            if watcher is not None and watcher.ident is not None:
                # Ledger-backed callbacks can briefly wait on the store.
                # Do not hold completed cleanup hostage to a late check.
                watcher.join(timeout=.5)
            if process.stdin and not process.stdin.closed:
                # A failed/aborted write may still have buffered pipe bytes.
                with contextlib.suppress(OSError):
                    process.stdin.close()
