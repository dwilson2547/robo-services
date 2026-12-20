import math

import pytest
from datetime import UTC, datetime, timedelta

from app.metrics import ROLE_COLUMNS, VERSION, haversine_km, one_line, processing, summarise

T0 = datetime(2026, 11, 3, 22, 37, 25, tzinfo=UTC)
BASE = 1_793_745_445_000_000


def test_the_row_query_feeds_every_role_the_metrics_read():
    # metrics 7 shipped without the wheel speeds in ROW_COLUMNS: every summary computed wheel_slip
    # from rows that had none. Version 8 exists to recompute them; this keeps the two lists together.
    from app.main import ROW_COLUMNS
    assert set(ROLE_COLUMNS) <= set(ROW_COLUMNS)
    assert {"imu_samples", "imu_up", "accel_cov", "accel_peaks", "gps_fixes"} <= set(ROW_COLUMNS)  # road.py
    assert VERSION >= 9


def row(i, speed, **kw):
    r = {"t": T0 + timedelta(seconds=i), "frame_base_us": BASE + i * 1_000_000, "speed_kph": speed, "rpm": 800.0,
         "brake_on": False, "brake_kpa": 0.0, "gear": 1.0, "prndl": "D", "odometer_km": 100.0, "coolant_c": 70.0,
         "oil_temp_c": None, "lat": None, "lon": None, "gps_speed_kph": None, "gps_fixes": 0,
         "gyro_mean": {"x": 0.0, "y": 0.0, "z": 0.0}, "imu_filled_in_frame": 0, "complete": True}
    r.update(kw)
    return r


def drive():
    rows = [row(i, 0.0, prndl="P", gear=15.0) for i in range(3)]                       # parked
    rows += [row(3 + i, 0.0, prndl="R", gear=14.0) for i in range(2)]                  # reverse
    speeds = [0, 10, 20, 30, 40, 50, 50, 50, 50, 50, 30, 10, 0, 0]                     # pull away, brake hard
    for j, s in enumerate(speeds):
        i = 5 + j
        rows.append(row(i, float(s), gear=1.0 if s < 25 else 2.0, rpm=800.0 + s * 40,
                        brake_on=j in (10, 11), brake_kpa=900.0 if j in (10, 11) else 0.0,
                        coolant_c=70.0 + j, odometer_km=100.0 + (1 if j > 8 else 0),
                        lat=42.0 + j * 0.0001, lon=-83.0, gps_fixes=1, gps_speed_kph=float(s),
                        gyro_mean={"x": 0.0, "y": 0.0, "z": 30.0 if j == 7 else 0.0}))
    return rows


def test_corners_with_entry_exit_apex_direction_and_heading_change():
    # 60 km/h; a 6 s right turn at 12 deg/s (0.36 g), a 4 s left at 15 deg/s (0.45 g) with the
    # speed dipping through it, then a 1 s left flick at 20 deg/s (0.59 g): two corners, the
    # flick dropped by the duration guard. Headings follow the turns exactly, so the drive signs.
    turns = [0] * 3 + [12] * 6 + [0] * 3 + [-15] * 4 + [0] * 3 + [-20] + [0] * 2
    speeds = [60.0] * 12 + [60.0, 55.0, 45.0, 50.0] + [60.0] * 6
    rows, heading = [], 90.0
    for i, w in enumerate(turns):
        heading = (heading + w) % 360
        rows.append(row(i, speeds[i], lat=42.0, lon=-83.0, gps_fixes=1, gps_speed_kph=60.0,
                        heading_deg=heading, gyro_mean={"x": 0.0, "y": 0.0, "z": float(w)}))
    m = summarise(rows)
    lat = lambda w: round(60 / 3.6 * math.radians(abs(w)) / 9.80665, 3)  # noqa: E731
    assert len(m["corners"]) == 2
    right, left = m["corners"]
    assert right["direction"] == "right" and right["peak_lat_g"] == lat(12)
    assert right["entry_speed_kph"] == 60.0 and right["exit_speed_kph"] == 60.0
    assert right["apex_speed_kph"] == 60.0 and right["heading_change_deg"] == 60.0  # 6 turns, 5 heading deltas
    assert right["duration_s"] == 6.0 and right["start"] == rows[3]["t"].isoformat()
    assert right["lat"] == 42.0 and right["lon"] == -83.0
    assert left["direction"] == "left" and left["peak_lat_g"] == lat(15)
    assert left["heading_change_deg"] == -45.0 and left["duration_s"] == 4.0
    assert left["entry_speed_kph"] == 60.0 and left["exit_speed_kph"] == 50.0
    assert left["apex_speed_kph"] == 45.0
    # the 1 s flick above threshold is not a corner
    assert all(c["start"] != rows[19]["t"].isoformat() for c in m["corners"])
    # the yaw fit is kept so corners can be compared across drives
    assert m["quality"]["lateral_signed"] is True
    assert m["quality"]["yaw_axis"] == [0.0, 0.0, 1.0]


def test_corners_without_headings_have_no_direction_but_are_kept():
    # same turns, no GPS at all: the sign is unknown, so no direction and no heading guard,
    # but the corners are real and stay (duration guard only)
    turns = [0] * 3 + [12] * 6 + [0] * 3 + [-15] * 4 + [0] * 3 + [-20] + [0] * 2
    rows = [row(i, 60.0, lat=42.0, lon=-83.0, gyro_mean={"x": 0.0, "y": 0.0, "z": float(w)})
            for i, w in enumerate(turns)]
    m = summarise(rows)
    assert len(m["corners"]) == 2
    assert all(c["direction"] is None and c["heading_change_deg"] is None for c in m["corners"])
    assert m["corners"][0]["peak_lat_g"] == round(60 / 3.6 * math.radians(12) / 9.80665, 3)
    assert m["quality"]["lateral_signed"] is False and m["quality"]["yaw_axis"] == [0.0, 0.0, 1.0]


def test_a_turn_the_gps_heading_does_not_show_is_not_a_corner():
    # gyro above the corner threshold for 3 s, but the heading never turns: guard drops it
    rows = [row(i, 60.0, lat=42.0, lon=-83.0, gps_fixes=1, gps_speed_kph=60.0, heading_deg=90.0,
                gyro_mean={"x": 0.0, "y": 0.0, "z": 12.0 if 3 <= i <= 5 else 0.0}) for i in range(8)]
    m = summarise(rows)
    assert m["corners"] == []
    assert m["peaks_g"]["lateral"] == round(60 / 3.6 * math.radians(12) / 9.80665, 3)  # the g was real


def test_wheel_slip_reference_and_braking_event_slip():
    # the hard-braking drive, with the fronts locking 15 kph under the rears through the event
    rows = drive()
    for i in (15, 16):
        rows[i].update({"wheel_fl_kph": rows[i]["speed_kph"] - 15.0, "wheel_fr_kph": rows[i]["speed_kph"] - 15.0,
                        "wheel_rl_kph": rows[i]["speed_kph"], "wheel_rr_kph": rows[i]["speed_kph"]})
    rows[5].update({"wheel_fl_kph": 16.09, "wheel_fr_kph": 16.09,  # the pull-away second: wheelspin
                    "wheel_rl_kph": 10.0, "wheel_rr_kph": 10.0, "gps_speed_kph": 12.0})
    m = summarise(rows)
    assert m["wheel_slip"] is not None
    # the lockup (-15, rows 15/16) is larger than the pull-away wheelspin (+6.09, row 5)
    assert m["wheel_slip"]["max_front_minus_rear_kph"] == -15.0
    assert m["wheel_slip"]["front_minus_rear_at"] == rows[15]["t"].isoformat()
    # wheels against GPS at row 15: mean (15+15+30+30)/4 = 22.5 against 30 kph ground speed
    assert m["wheel_slip"]["max_wheel_minus_gps_kph"] == -7.5
    assert m["wheel_slip"]["wheel_minus_gps_at"] == rows[15]["t"].isoformat()
    assert len(m["braking_events"]) == 1
    assert m["braking_events"][0]["max_front_minus_rear_kph"] == -15.0


def test_without_wheel_roles_there_is_no_slip_reference():
    m = summarise(drive(), frames_received=19, completeness_pct=100.0)
    assert m["wheel_slip"] is None
    assert m["braking_events"][0]["max_front_minus_rear_kph"] is None
    assert "wheel_fl_kph" in m["quality"]["roles_unavailable"]


def test_braking_events_carry_speeds_location_and_peak():
    m = summarise(drive(), frames_received=19, completeness_pct=100.0)
    # 50 -> 10 km/h over the two intervals j=10,11: one event, entry 30 exit 10, peak -0.57 g
    assert len(m["braking_events"]) == 1
    b = m["braking_events"][0]
    assert b["start"] == drive()[15]["t"].isoformat() and b["duration_s"] == 2.0
    assert b["entry_speed_kph"] == 30.0 and b["exit_speed_kph"] == 10.0
    assert b["peak_lon_g"] < -0.35 and b["lat"] == 42.001 and b["lon"] == -83.0


def test_a_short_drive():
    m = summarise(drive(), frames_received=19, completeness_pct=100.0)
    assert m["duration_s"] == 19.0 and m["moving_s"] == 11.0 and m["stops"] == 1
    assert m["idle_s"] == 8.0  # parked, reversing at 0 km/h, and the two stopped seconds, engine running
    assert m["selector_s"] == {"D": 14.0, "P": 3.0, "R": 2.0}
    assert m["gears_s"] == {"1": 6.0, "2": 8.0} and m["shifts"] == 2  # up to 2nd, back down to 1st
    assert m["brakes"] == {"applications": 1, "seconds": 2.0, "max_kpa": 900.0}
    assert m["distance_km"]["odometer"] == 1.0
    # the last two fixes are stopped: segments ending at a standstill add nothing
    assert abs(m["distance_km"]["gps"] - haversine_km(42.0, -83.0, 42.0011, -83.0)) < 1e-3
    assert m["distance_km"]["can"] == round(sum([0, 10, 20, 30, 40, 50, 50, 50, 50, 50, 30, 10, 0, 0]) / 3600, 3)
    # 50 -> 10 km/h over 2 s is -0.57 g: one hard-braking event spanning two intervals
    assert m["events"]["hard_braking"] == 1 and m["peaks_g"]["braking"] < -0.35
    assert m["events"]["hard_acceleration"] == 0  # +10 km/h per second is 0.28 g
    # 50 km/h at 30 deg/s is 0.74 g lateral
    assert m["events"]["sharp_cornering"] == 1 and abs(m["peaks_g"]["lateral"] - 13.889 * 0.5236 / 9.80665) < 1e-3
    # that corner runs one interval only: it counts as an event, but is too short for the corner list
    assert m["corners"] == []
    assert m["peaks_g"]["lateral_right"] is None and m["peaks_g"]["lateral_left"] is None  # no headings: no sign
    assert m["temperatures_c"]["coolant"] == {"start": 70.0, "max": 83.0, "end": 83.0}
    assert m["temperatures_c"]["oil"] is None
    assert m["quality"]["frames_used"] == 19 and m["quality"]["intervals_without_gps"] == 5
    assert m["quality"]["roles_unavailable"] == ["throttle_pct", "steering_deg", "oil_temp_c",
                                                 "wheel_fl_kph", "wheel_fr_kph", "wheel_rl_kph", "wheel_rr_kph"]
    assert "km (GPS" in one_line("s1", m)


def test_without_prndl_every_gear_counts_and_nothing_is_reported_for_missing_roles():
    rows = [row(i, 20.0, prndl=None, gear=float(1 + i // 2)) for i in range(4)]
    m = summarise(rows)
    assert m["selector_s"] == {} and m["gears_s"] == {"1": 2.0, "2": 2.0} and m["shifts"] == 1


def test_no_rows():
    assert summarise([])["empty"] is True


def test_parked_gps_drift_adds_no_distance():
    rows = [row(i, 0.0, prndl="P", lat=42.0 + (i % 2) * 0.0002, lon=-83.0, gps_fixes=1) for i in range(10)]
    assert summarise(rows)["distance_km"]["gps"] == 0.0
    no_can = [row(i, None, lat=42.0 + i * 0.0002, lon=-83.0, gps_fixes=1, gps_speed_kph=80.0) for i in range(3)]
    assert summarise(no_can)["distance_km"]["gps"] > 0.04  # without CAN speed, GPS speed decides


def test_processing_lags_per_frame_and_time_to_summary():
    base = datetime(2026, 11, 3, 21, 0, 0, tzinfo=UTC)
    rows = []
    for i in range(20):  # frame i ends at base + i + 1 s; upload 1..20 s, pipeline 0.2 s (one frame 9 s)
        start = base + timedelta(seconds=i)
        received = start + timedelta(seconds=1 + (i + 1))
        rows.append({"frame_base_us": int(start.timestamp() * 1e6), "received_at": received,
                     "written_at": received + timedelta(seconds=9 if i == 7 else 0.2)})
    rows.append({"frame_base_us": 0, "received_at": None, "written_at": None})  # written before the times: ignored
    ended = base + timedelta(seconds=20)
    p = processing(rows, ended_at=ended, first_summary_at=ended + timedelta(seconds=150))
    assert p == {"frames_timed": 20,
                 "upload_lag_s": {"p50": 10.0, "p95": 19.0, "max": 20.0},
                 "pipeline_lag_s": {"p50": 0.2, "p95": 0.2, "max": 9.0},
                 "summary_after_end_s": 150.0}
    # a recompute keeps the first value
    assert processing(rows, ended_at=ended, first_summary_at=ended + timedelta(hours=2),
                      after_end_s=150.0)["summary_after_end_s"] == 150.0
    assert processing(rows, ended_at=None, first_summary_at=ended)["summary_after_end_s"] is None
    assert processing([{"frame_base_us": 1, "received_at": None, "written_at": None}],
                      ended_at=ended, first_summary_at=ended) is None


def test_left_and_right_peaks_when_gps_headings_set_the_sign():
    # 60 km/h; right turns at 12 deg/s, one left at -20 deg/s (+ = compass heading increasing);
    # the dongle is mounted upside down, so a right turn reads +z
    turns = [0, 12, 12, 0, 0, -20, 0, 0, 12, 0] * 3  # 12 turning seconds: enough to check the axis
    rows, heading = [], 90.0
    for i, w in enumerate(turns):
        heading = (heading + w) % 360
        rows.append(row(i, 60.0, lat=42.0, lon=-83.0, gps_fixes=1, gps_speed_kph=60.0, heading_deg=heading,
                        gyro_mean={"x": 0.0, "y": 0.0, "z": float(w)}))
    m = summarise(rows)
    lat = lambda w: 60 / 3.6 * math.radians(w) / 9.80665  # noqa: E731
    assert m["peaks_g"]["lateral_right"] == round(lat(12), 3)
    assert m["peaks_g"]["lateral_left"] == round(lat(20), 3)
    assert m["peaks_g"]["lateral"] == round(lat(20), 3)
    assert m["events"]["sharp_cornering"] == 3  # the three lefts (0.59 g); the rights are 0.36 g


def bumpy(i, peak, kph=50.0):
    """A row at kph with IMU: `peak` m/s2 straight up at 500 ms into the row."""
    return row(i, kph, gps_speed_kph=kph, lat=10.0 + i * 1e-4, lon=20.0, gps_fixes=1, imu_samples=50,
               imu_up={"x": 0.0, "y": 0.0, "z": 1.0},
               accel_cov={"xx": 0.1, "yy": 0.1, "zz": 0.1, "xy": 0.0, "xz": 0.0, "yz": 0.0},
               accel_peaks=[{"x": 0.0, "y": 0.0, "z": peak, "ms": 500}])


def test_road_block_rated_distance_roughest_stretch_and_hits():
    peaks = [1.0] * 60 + [3.0] * 60  # 833 m Smooth, then 833 m Very rough
    peaks[20] = 9.0  # one hard hit on the smooth part
    road = summarise([bumpy(i, p) for i, p in enumerate(peaks)])["road"]
    assert (road["axis"], road["scale"], road["bands_version"]) == ("quaternion", 1.0, 1)
    assert road["rated_km"] == 1.667 and road["median_rough"] == 2.0
    assert road["km_by_level"] == {"1": 0.833, "2": 0.0, "3": 0.0, "4": 0.0, "5": 0.833}
    worst = road["roughest_500m"]
    assert (worst["start_s"], worst["mean_rough"], worst["level"]) == (60.0, 3.0, 5)
    assert 500 <= worst["length_m"] <= 750 and worst["lat"] is not None
    [hit] = road["hits"]
    assert (hit["s"], hit["peak_g"], hit["kph"]) == (20.5, 0.92, 50.0)
    assert hit["lat"] == pytest.approx(10.0 + 20.5e-4 - 0.5e-4)  # between the fixes, each mid-row


def test_road_block_on_the_vehicles_scale():
    peaks = [1.0] * 60 + [3.0] * 60
    peaks[20] = 9.0
    road = summarise([bumpy(i, p) for i, p in enumerate(peaks)], road_scale=0.5)["road"]
    assert road["scale"] == 0.5 and road["median_rough"] == 1.0
    assert road["hits"] == []  # 0.46 g on the baseline: not a hit


def test_road_block_without_imu_rates_nothing():
    road = summarise(drive())["road"]
    assert road["axis"] == "yaw"  # the fallback axis, from the turn; still no jolts to rate
    assert road["rated_km"] == 0.0 and road["median_rough"] is None
    assert road["roughest_500m"] is None and road["hits"] == []
