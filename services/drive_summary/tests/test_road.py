import math
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest

from app import road as R
from app.road import G, level_of, road, vertical_axis

T0 = datetime(2026, 12, 19, 15, 0, 0, tzinfo=UTC)
UP = {"x": 0.0, "y": 0.0, "z": 1.0}


def row(i, peak=1.0, kph=50.0, up=UP, samples=50, ms=500, side=0.0, t=None):
    """One 1 s row. `peak` is the hardest jolt along `up` (m/s2), `side` one across it."""
    ux, uy, uz = up["x"], up["y"], up["z"]
    sx, sz = uz, -ux  # across `up` in the x-z plane (up has no y here)
    return {"t": t if t is not None else T0 + timedelta(seconds=i), "speed_kph": kph, "gps_speed_kph": kph,
            "imu_samples": samples, "imu_up": up, "lat": 10.0 + i * 1e-4, "lon": 20.0,
            "accel_cov": {"xx": 0.1, "yy": 0.1, "zz": 0.1, "xy": 0.0, "xz": 0.0, "yz": 0.0},
            "accel_peaks": [{"x": peak * ux, "y": peak * uy, "z": peak * uz, "ms": ms},
                            {"x": side * sx, "y": 0.0, "z": side * sz, "ms": 100}]}


def drive(peaks, **kw):
    return [row(i, p, **kw) for i, p in enumerate(peaks)]


def test_index_is_the_vertical_peak_as_felt_at_50_kph():
    at50 = road(drive([2.0] * 60))
    assert at50.source == "quaternion"
    assert at50.index[30] == pytest.approx(2.0)
    assert at50.rough[30] == pytest.approx(2.0) and at50.level[30] == 3
    at100 = road(drive([2.0] * 60, kph=100.0))
    assert at100.index[30] == pytest.approx(2.0 / 2 ** R.K)


def test_a_sideways_jolt_does_not_count_on_a_tilted_mount():
    a = math.radians(40)
    tilted = {"x": math.sin(a), "y": 0.0, "z": math.cos(a)}
    rd = road(drive([1.5] * 60, up=tilted, side=8.0))
    assert rd.axis == pytest.approx((math.sin(a), 0.0, math.cos(a)))
    assert rd.index[30] == pytest.approx(1.5)
    assert rd.hits == []


def test_the_axis_is_the_drive_median_of_imu_up():
    tilt = math.radians(10)
    ups = [{"x": math.sin(tilt) * (1 if i % 2 == 0 else -1), "y": 0.0, "z": math.cos(tilt)} for i in range(61)]
    rows = [row(i, up=ups[i]) for i in range(61)]
    axis, source = vertical_axis(rows)
    assert source == "quaternion"
    assert axis == pytest.approx((math.sin(tilt), 0.0, math.cos(tilt)))  # 31 of 61 lean +x: the median does too
    # rows standing still don't count towards the axis
    for r in rows[:40]:
        r["speed_kph"] = r["gps_speed_kph"] = 0.0
    assert vertical_axis(rows) == (None, None)


def test_too_few_imu_up_falls_back_to_the_yaw_axis_then_to_nothing():
    rows = drive([2.0] * 60)
    for r in rows[R.MIN_UP_ROWS - 1:]:
        r["imu_up"] = None
    yaw = road(rows, yaw_axis=(0.0, 0.0, -1.0))
    assert yaw.source == "yaw" and yaw.axis == (0.0, 0.0, -1.0)
    assert yaw.index[30] == pytest.approx(2.0)  # the sign of the axis doesn't matter
    none = road(rows)
    assert none.source is None and none.axis is None
    assert all(x is None for x in none.index + none.rough + none.level) and none.hits == []
    assert none.dist_m[1] == pytest.approx(50 / 3.6)


def test_slow_thin_or_empty_rows_are_not_rated():
    rows = drive([2.0] * 60)
    rows[10]["speed_kph"] = rows[10]["gps_speed_kph"] = R.MIN_KPH - 1
    rows[11]["imu_samples"] = R.MIN_SAMPLES - 1
    rows[12]["accel_cov"] = rows[12]["accel_peaks"] = None
    rows[13]["speed_kph"] = None  # GPS speed stands in
    rd = road(rows)
    assert rd.index[10] is None and rd.index[11] is None and rd.index[12] is None
    assert rd.rough[10] is None and rd.level[10] is None
    assert rd.index[13] == pytest.approx(2.0)


def test_one_hard_jolt_on_a_smooth_road_is_a_hit_not_a_rough_stretch():
    peaks = [1.0] * 60
    peaks[30] = 9.0  # 0.92 g
    rd = road(drive(peaks))
    assert rd.rough[30] == pytest.approx(1.0) and rd.level[30] == 1  # the median over +-50 m
    assert len(rd.hits) == 1
    hit = rd.hits[0]
    assert (hit.row, hit.ms, hit.kph) == (30, 500, 50.0)
    assert hit.peak_g == pytest.approx(9.0 / G)


def test_a_rough_stretch_is_rough_not_a_string_of_hits():
    rd = road(drive([9.0] * 60))
    assert rd.level[30] == 5
    assert rd.hits == []  # nothing stands out from the road around it


def test_a_small_jolt_or_a_slow_one_is_not_a_hit():
    peaks = [1.0] * 60
    peaks[20] = R.HIT_MIN_G * G * 0.95
    assert road(drive(peaks)).hits == []
    peaks = [0.3] * 60
    peaks[30] = 9.0
    rows = drive(peaks)
    for r in rows:
        r["speed_kph"] = r["gps_speed_kph"] = R.HIT_MIN_KPH - 1
    assert road(rows).hits == []


def test_a_jolt_across_a_row_boundary_is_one_hit_and_two_jolts_are_two():
    peaks = [1.0] * 60
    peaks[30], peaks[31] = 9.0, 10.0
    rows = drive(peaks)
    rows[30]["accel_peaks"][0]["ms"] = 900
    rows[31]["accel_peaks"][0]["ms"] = 100  # 0.2 s after row 30's
    hits = road(rows).hits
    assert [(h.row, h.ms) for h in hits] == [(31, 100)]  # the harder of the two
    peaks[31], peaks[40] = 1.0, 9.0
    assert [h.row for h in road(drive(peaks)).hits] == [30, 40]


def test_bands_and_levels():
    assert level_of(None) is None
    assert level_of(R.BANDS[0] - 0.01) == 1
    assert level_of(R.BANDS[0]) == 2
    assert level_of(R.BANDS[-1]) == 5
    assert len(R.LEVELS) == len(R.BANDS) + 1


def test_hit_position_is_interpolated_between_fix_times():
    rows = drive([1.0] * 3)  # one fix a row: taken mid-row on average
    lat = lambda h: R.hit_position(rows, h)[0]  # noqa: E731
    assert lat(R.Hit(1, 250, 1.0, 50.0)) == pytest.approx(10.0 + 0.75e-4)  # before row 1's fix: toward row 0's
    assert lat(R.Hit(1, 750, 1.0, 50.0)) == pytest.approx(10.0 + 1.25e-4)  # after it: toward row 2's
    for r in rows:
        r["gps_fixes"] = 10  # 10 Hz: the row keeps a fix near its end
    assert lat(R.Hit(1, 250, 1.0, 50.0)) == pytest.approx(10.0 + 0.3e-4)
    assert R.hit_position(rows, R.Hit(0, 250, 1.0, 50.0)) == (rows[0]["lat"], rows[0]["lon"])  # no fix before
    assert R.hit_position(rows, R.Hit(2, 990, 1.0, 50.0)) == (rows[2]["lat"], rows[2]["lon"])  # none after
    rows[0]["t"] = rows[1]["t"] - timedelta(seconds=R.MAX_GAP_S + 1)
    assert R.hit_position(rows, R.Hit(1, 250, 1.0, 50.0)) == (rows[1]["lat"], rows[1]["lon"])  # too far off
    rows[1]["lat"] = None
    assert R.hit_position(rows, R.Hit(1, 250, 1.0, 50.0)) is None


# --- from the self-review: what a hit is compared with


def test_a_hit_is_compared_with_the_road_around_it_not_with_itself():
    rows = drive([1.0] * 60)
    for i, r in enumerate(rows):
        if i not in (29, 30, 31):
            r["accel_cov"] = r["accel_peaks"] = None  # IMU missing around the hit
    for i, p in ((29, 5.0), (30, 9.0), (31, 1.0)):
        rows[i]["accel_peaks"] = row(i, p)["accel_peaks"]
        rows[i]["accel_cov"] = row(i)["accel_cov"]
    assert [h.row for h in road(rows).hits] == [30]  # 9 >= 2 x median(5, 1); with itself counted the median is 5
    rows[29]["accel_cov"] = rows[29]["accel_peaks"] = None
    assert road(rows).hits == []  # one row of road around it is too little to tell


def test_a_stop_does_not_lower_the_road_a_hit_is_compared_with():
    peaks = [0.1] * 60 + [5.0] * 40  # a minute at a light, then a rough road
    peaks[61] = 9.0  # rough, but not twice the road around it
    rows = drive(peaks)
    for r in rows[:60]:
        r["speed_kph"] = r["gps_speed_kph"] = 0.0
    assert road(rows).hits == []


def test_the_scale_brings_a_car_to_the_baseline_index_levels_and_hits():
    peaks = [1.5] * 60
    peaks[30] = 4.0  # 0.41 g as read: under the hit floor
    as_read = road(drive(peaks))
    assert as_read.scale == 1.0 and as_read.level[10] == 2 and as_read.hits == []
    scaled = road(drive(peaks), scale=2.0)  # a car whose mount reads half the baseline's jolts
    assert scaled.scale == 2.0
    assert scaled.index[10] == pytest.approx(3.0) and scaled.level[10] == 5
    assert [h.row for h in scaled.hits] == [30] and scaled.hits[0].peak_g == pytest.approx(8.0 / G)


def test_the_registry_copy_is_the_same_file():
    here = Path(__file__).resolve().parents[1] / "app" / "road.py"
    there = Path(__file__).resolve().parents[2] / "registry" / "app" / "services" / "road.py"
    assert here.read_text() == there.read_text(), "services/registry/app/services/road.py differs: copy one over the other"
