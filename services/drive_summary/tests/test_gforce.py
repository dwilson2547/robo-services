import math
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest

from app.gforce import G, g_forces, principal_axis

T0 = datetime(2026, 12, 11, 17, 10, 5, tzinfo=UTC)


def rot(axis: str, deg: float):
    c, s = math.cos(math.radians(deg)), math.sin(math.radians(deg))
    return {
        "x": ((1, 0, 0), (0, c, -s), (0, s, c)),
        "y": ((c, 0, s), (0, 1, 0), (-s, 0, c)),
        "z": ((c, -s, 0), (s, c, 0), (0, 0, 1)),
    }[axis]


def apply(m, v):
    return tuple(sum(m[i][j] * v[j] for j in range(3)) for i in range(3))


FLAT = ((1, 0, 0), (0, 1, 0), (0, 0, 1))


def drive(turns, kph=50.0, mount=FLAT, heading0=350.0, gps=True, extra=None):
    """One row per second. turns[i] is the yaw rate in row i, deg/s, + = clockwise from
    above (a right turn, compass heading increasing). The car's up axis is +z, so a right
    turn reads -z in the car's frame; `mount` rotates that into the sensor's frame. The
    heading is the GPS fix at the end of the row's second."""
    rows, heading = [], heading0
    for i, w in enumerate(turns):
        heading = (heading + w) % 360.0
        gyro = apply(mount, (0.0, 0.0, -w))
        if extra and i in extra:  # e.g. a bump: pitch or roll rate on top
            gyro = tuple(a + b for a, b in zip(gyro, apply(mount, extra[i])))
        rows.append({"t": T0 + timedelta(seconds=i), "speed_kph": kph, "gps_speed_kph": kph if gps else None,
                     "heading_deg": heading if gps else None, "gyro_mean": dict(zip("xyz", gyro))})
    return rows


TURNS = [0, 0, 10, 20, 20, 10, 0, 0, -15, -25, -15, 0, 0, 5, 12, 5, 0, -8, -8, 0] * 2


def lat_for(w, kph=50.0):
    return kph / 3.6 * math.radians(w) / G


def test_right_turns_are_positive_and_left_turns_negative():
    g = g_forces(drive(TURNS))
    assert g.signed
    for w, lat in zip(TURNS, g.lateral):
        assert lat == pytest.approx(lat_for(w), abs=1e-9)
    assert max(g.lateral) == pytest.approx(lat_for(20))
    assert min(g.lateral) == pytest.approx(lat_for(-25))


def matmul(a, b):
    return tuple(tuple(sum(a[i][k] * b[k][j] for k in range(3)) for j in range(3)) for i in range(3))


@pytest.mark.parametrize("mount", [
    rot("x", 180),                        # upside down: the eigenvector's arbitrary sign must not leak through
    rot("y", 90),                         # on its side: yaw is the sensor's x
    matmul(rot("x", 30), rot("z", 40)),   # tilted 30 deg and turned 40 deg
], ids=["upside-down", "on-its-side", "skewed"])
def test_the_mount_does_not_change_the_result(mount):
    g = g_forces(drive(TURNS, mount=mount))
    assert g.signed
    for w, lat in zip(TURNS, g.lateral):
        assert lat == pytest.approx(lat_for(w), abs=1e-6)


def test_a_turn_through_north_is_not_a_full_circle():
    # heading0 350 and +10..+20 deg/s steps cross 360 -> 0; a naive difference reads -340
    rows = drive([15] * 3 + TURNS, heading0=340.0)
    assert [r["heading_deg"] for r in rows[:2]] == [355.0, 10.0]
    g = g_forces(rows)
    assert g.signed and g.lateral[1] == pytest.approx(lat_for(15))


def test_bumps_on_a_straight_add_nothing_sideways():
    # 60 deg/s of pitch for a second on a straight; the old speed x |gyro| read 1.47 g here
    g = g_forces(drive(TURNS, extra={6: (60.0, 0.0, 0.0)}))
    assert TURNS[6] == 0 and abs(g.lateral[6]) < 0.02


def test_without_gps_headings_only_the_magnitude_is_known():
    g = g_forces(drive(TURNS, gps=False))
    assert not g.signed
    for w, lat in zip(TURNS, g.lateral):
        assert lat == pytest.approx(abs(lat_for(w)), abs=1e-9)


def test_too_few_moving_headings_leave_the_sign_unknown():
    # the heading is trusted only at 20 km/h and up: a 15 km/h drive can't set the sign
    assert not g_forces(drive(TURNS, kph=15.0)).signed
    assert not g_forces(drive(TURNS[:9])).signed  # 8 heading changes, 10 needed


def test_slow_rows_and_rows_without_imu_have_no_lateral():
    rows = drive(TURNS)
    rows[3]["speed_kph"] = 9.0
    rows[4]["gyro_mean"] = None
    rows[5]["speed_kph"] = None
    g = g_forces(rows)
    assert g.signed and g.lateral[3] is None and g.lateral[4] is None and g.lateral[5] is None
    assert g.lateral[2] == pytest.approx(lat_for(10))


def test_parked_rows_with_a_zero_heading_do_not_set_the_sign():
    # a phone fix without a bearing is sent as heading 0 (CANStream FrameAssembler)
    parked = [{"t": T0 + timedelta(seconds=i), "speed_kph": 0.0, "gps_speed_kph": 0.0,
               "heading_deg": 0.0 if i % 2 else 180.0, "gyro_mean": {"x": 0.0, "y": 0.0, "z": 30.0}} for i in range(12)]
    moving = drive(TURNS)
    for i, r in enumerate(moving):
        r["t"] = T0 + timedelta(seconds=12 + i)
    g = g_forces(parked + moving)
    assert g.signed and g.lateral[12 + 3] == pytest.approx(lat_for(TURNS[3]))
    assert all(x is None for x in g.lateral[:12])


def test_longitudinal_is_the_central_difference_and_stops_at_gaps():
    rows = drive([0] * 8)
    for i, kph in enumerate([0, 10, 20, 30, 30, 30, 20, 0]):
        rows[i]["speed_kph"] = kph
    rows[5]["t"] += timedelta(seconds=3)  # a gap before row 5 (and after it)
    for r in rows[6:]:
        r["t"] += timedelta(seconds=3)
    g = g_forces(rows)
    assert g.longitudinal[0] is None and g.longitudinal[-1] is None
    assert g.longitudinal[1] == pytest.approx(20 / 3.6 / 2 / G)
    assert g.longitudinal[4] is None and g.longitudinal[5] is None  # neighbours across the gap
    assert g.longitudinal[6] == pytest.approx(-30 / 3.6 / 2 / G)


def test_no_gyro_at_all():
    rows = drive(TURNS)
    for r in rows:
        r["gyro_mean"] = None
    g = g_forces(rows)
    assert g.yaw_axis is None and not g.signed and all(x is None for x in g.lateral)
    assert g_forces([]).lateral == []


def test_principal_axis_finds_the_turning_axis():
    axis = principal_axis([(0.1, 0.0, -20.0), (-0.2, 0.1, 15.0), (0.0, 0.0, 0.0)])
    assert abs(axis[2]) == pytest.approx(1.0, abs=1e-3)
    assert principal_axis([(0.0, 0.0, 0.0)]) is None


def test_the_registry_copy_is_the_same_file():
    here = Path(__file__).resolve().parents[1] / "app" / "gforce.py"
    there = Path(__file__).resolve().parents[2] / "registry" / "app" / "services" / "gforce.py"
    assert here.read_text() == there.read_text(), "services/registry/app/services/gforce.py differs: copy one over the other"


# --- from the self-review: the axis must not be fooled, and one odd row must not spoil a drive

def test_bumps_on_long_straights_do_not_become_the_yaw_axis():
    # 60 straight seconds of hard pitching (more gyro energy than all the turning), 24 turning ones
    straight = [0] * 60
    bumps = {i: (25.0 if i % 2 else -25.0, 0.0, 0.0) for i in range(60)}
    g = g_forces(drive(straight + TURNS, extra=bumps))
    assert g.signed and abs(g.yaw_axis[2]) > 0.99
    for w, lat in zip(TURNS, g.lateral[60:]):
        assert lat == pytest.approx(lat_for(w), abs=1e-6)
    assert max(abs(x) for x in g.lateral[:60]) < 1e-6  # pitch adds nothing sideways


def test_a_gyro_that_does_not_follow_the_heading_gives_no_lateral():
    rows = drive(TURNS)
    for i, r in enumerate(rows):  # rotation unrelated to the turns (e.g. a dongle loose in a cupholder)
        r["gyro_mean"] = {"x": 0.0, "y": 0.0, "z": [7.0, -3.0, 11.0, -9.0, 2.0][i % 5]}
    g = g_forces(rows)
    assert not g.signed and g.yaw_axis is None and all(x is None for x in g.lateral)
    assert g.longitudinal[5] == 0.0  # longitudinal does not need the gyro


def test_one_short_gap_does_not_switch_g_off_for_the_drive():
    rows = drive(TURNS)
    rows.insert(5, dict(rows[4], t=rows[4]["t"] + timedelta(seconds=0.4)))  # a stray row 0.4 s after row 4
    for i, kph in enumerate([40, 45, 50]):
        rows[10 + i]["speed_kph"] = kph
    g = g_forces(rows)
    assert g.signed
    assert g.lateral[20] == pytest.approx(lat_for(TURNS[19]))
    assert g.longitudinal[11] == pytest.approx(10 / 3.6 / 2 / G)


def test_a_moving_fix_without_a_bearing_is_skipped():
    rows = drive(TURNS)
    for i in (3, 9, 14, 23, 29):  # sent as heading 0: jumps of up to 180 deg in a second
        rows[i]["heading_deg"] = 0.0
    g = g_forces(rows)
    assert g.signed
    for w, lat in zip(TURNS, g.lateral):
        assert lat == pytest.approx(lat_for(w), abs=1e-9)


def test_a_phone_heading_that_arrives_late_still_sets_the_sign():
    # the phone's own GPS reports a turn 1-3 s after the gyro sees it (measured on 2026-11 drives)
    for late in (1, 2, 3):
        rows = drive(TURNS)
        headings = [r["heading_deg"] for r in rows]
        for i, r in enumerate(rows):
            r["heading_deg"] = headings[max(0, i - late)]
        g = g_forces(rows)
        assert g.signed, late
        for w, lat in zip(TURNS, g.lateral):  # the values come from the gyro, which is in step
            assert lat == pytest.approx(lat_for(w), abs=1e-6)
