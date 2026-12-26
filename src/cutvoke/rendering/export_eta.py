"""Advisory FFmpeg ETA; encoding progress and terminal state are independent."""
from __future__ import annotations

from collections import deque
import math


class EncodingEta:
    """Estimate from sustained recent advancement, not cumulative startup speed.

    FFmpeg's raw speed includes decoder/encoder startup. Keep that telemetry in
    the public progress payload, but sample the output clock independently once
    enough work has actually advanced. Withhold ETA for sparse/stalled progress
    and inconsistent recent rates. This is an estimate, not a timeout.
    """

    def __init__(self) -> None:
        self._samples: deque[tuple[float, float]] = deque()

    def estimate(self, processed: float, total: float | None,
                 speed: float | None, now: float, *, complete: bool = False) -> float | None:
        samples = self._samples
        if complete or not math.isfinite(processed) or processed <= 0:
            samples.clear()
            return None
        if samples and (processed < samples[-1][1] or now < samples[-1][0]
                        or now - samples[-1][0] >= 2.0):
            samples.clear()  # A restart or sparse/stalled progress must warm up again.
        if not samples or processed > samples[-1][1]:
            samples.append((now, processed))
        while len(samples) > 1 and now - samples[0][0] > 5.0:
            samples.popleft()
        if (len(samples) < 3 or not total or not math.isfinite(total)
                or processed >= total or processed < max(1.0, total * .1)
                or speed is None or not math.isfinite(speed) or speed <= 0):
            return None
        first, last = samples[0], samples[-1]
        elapsed = last[0] - first[0]
        if elapsed < 3.0:
            return None
        middle = min(list(samples)[1:-1], key=lambda s: abs(s[0] - (first[0] + elapsed / 2)))
        left_elapsed, right_elapsed = middle[0] - first[0], last[0] - middle[0]
        if min(left_elapsed, right_elapsed) < 1.0:
            return None
        left_rate = (middle[1] - first[1]) / left_elapsed
        right_rate = (last[1] - middle[1]) / right_elapsed
        if not 0.5 * left_rate <= right_rate <= 2 * left_rate:
            return None
        measured_rate = (last[1] - first[1]) / elapsed
        return (total - processed) / measured_rate
