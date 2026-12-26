"""Deterministic tests for the advisory FFmpeg ETA, independent of rendering."""
import unittest
from cutvoke.rendering.export_eta import EncodingEta


class EncodingEtaTest(unittest.TestCase):
    def test_startup_telemetry_is_not_an_estimate(self):
        eta = EncodingEta()
        # Frozen 30 s portrait engine witness: first positive sample implied
        # 669 s yet actual remaining wall time was 51 s.
        self.assertIsNone(eta.estimate(0, 30, None, 9.895))
        self.assertIsNone(eta.estimate(.366667, 30, .0443, 10.15))
        self.assertIsNone(eta.estimate(.533333, 30, .0626, 10.661))
        # Constructed steady 0.5x post-startup pace, raw speed still lagging.
        eta = EncodingEta()
        for i in range(4):
            self.assertIsNone(eta.estimate(1 + i*.5, 30, .2, 10+i))
        self.assertAlmostEqual(eta.estimate(3, 30, .2, 14), 54)

    def test_observations_need_elapsed_time_not_poll_count(self):
        eta = EncodingEta()
        for i in range(12):
            self.assertIsNone(eta.estimate(3+i*.1, 30, 1, 1+i*.1))
        self.assertIsNone(eta.estimate(5, 30, 1, 3))
        self.assertAlmostEqual(eta.estimate(6, 30, 1, 4), 24)

    def test_stall_reset_retry_and_complete(self):
        eta = EncodingEta()
        for i in range(3):
            self.assertIsNone(eta.estimate(3+i, 30, 1, 1+i))
        self.assertEqual(eta.estimate(6, 30, 1, 4), 24)
        self.assertIsNone(eta.estimate(6, 30, .6, 6))
        self.assertIsNone(eta.estimate(6, 30, .6, 7))
        self.assertIsNone(eta.estimate(7, 30, 1, 7.5))
        self.assertIsNone(eta.estimate(3, 30, .5, 8))  # restart
        self.assertIsNone(eta.estimate(4, 30, 1, 9))
        self.assertIsNone(eta.estimate(5, 30, 1, 10))
        self.assertEqual(eta.estimate(6, 30, 1, 11), 24)
        self.assertIsNone(eta.estimate(30, 30, 1, 12, complete=True))

    def test_unknown_total_invalid_speed_and_short_exports(self):
        eta = EncodingEta()
        self.assertIsNone(eta.estimate(3, None, 1, 1))
        self.assertIsNone(eta.estimate(4, 30, float("nan"), 2))
        self.assertIsNone(eta.estimate(5, 30, 0, 3))
        self.assertIsNone(eta.estimate(6, 30, None, 4))
        self.assertIsNone(eta.estimate(7, 7, 1, 5))
        self.assertIsNone(eta.estimate(.1, .5, 1, 5.1))
        self.assertIsNone(eta.estimate(.5, .5, 1, 5.2, complete=True))

    def test_inconsistent_recent_rates_withhold_estimate(self):
        eta = EncodingEta()
        self.assertIsNone(eta.estimate(3, 30, 1, 1))
        self.assertIsNone(eta.estimate(3.1, 30, 1, 2))
        self.assertIsNone(eta.estimate(3.2, 30, 1, 3))
        self.assertIsNone(eta.estimate(6.2, 30, 1, 4))
        # Once the old slow samples leave the local window, estimate again.
        for tick in (5, 6, 7, 8, 9):
            result = eta.estimate(6.2+3*(tick-4), 30, 1, tick)
        self.assertAlmostEqual(result, (30-21.2)/3)
