"""Lap metrics against a track: the s-coordinate (snapping a session's rows onto the
track's geometry from the start line), the laps that fall out of the s-wrap, delta-time
and sectors on top (docs/plans/2026-12-12-corner-and-lap-metrics.md §4)."""

from datetime import UTC, datetime, timedelta

from app.services.track_metrics import Course, delta_trace, lap_summaries, polyline, sector_stats, session_laps

T0 = datetime(2026, 12, 13, 15, 0, 0, tzinfo=UTC)
LAT = 42.0
# a 1000 m square course: 250 m per side, driven counterclockwise
SIDE = 250.0
D_LAT = SIDE / 110_574.0            # degrees of latitude per side
D_LON = SIDE / (111_320.0 * 0.743)  # at lat 42 the parallel is cos(42) shorter
SQUARE = {"type": "LineString", "coordinates": [
    [0.0, LAT], [D_LON, LAT], [D_LON, LAT + D_LAT], [0.0, LAT + D_LAT], [0.0, LAT],
]}
START_LINE = {"type": "Feature", "geometry": {"type": "Point", "coordinates": [D_LON, LAT]}}


def on_square(t: float) -> tuple[float, float]:
    """(lat, lon) a fraction t around the square from its first corner; t may be negative
    or run past 4 (divmod wraps the side index)."""
    side, frac = divmod(t, 1.0)
    x, y = [(0.0, 0.0), (D_LON, 0.0), (D_LON, D_LAT), (0.0, D_LAT)][int(side) % 4]
    nx, ny = [(D_LON, 0.0), (0.0, D_LAT), (-D_LON, 0.0), (0.0, -D_LAT)][int(side) % 4]
    return LAT + y + frac * ny, x + frac * nx


def rows(ts, speed_mps=25.0):
    """vehicle_state-like rows driving the square: one point per second of `ts` (may
    start negative or far in; divmod wraps the course), at speed_mps along it."""
    return [{"t": T0 + timedelta(seconds=t), "lat": on_square(t * speed_mps / SIDE)[0],
             "lon": on_square(t * speed_mps / SIDE)[1], "kph": speed_mps * 3.6}
            for t in ts]


def test_the_geojson_shapes_of_a_track_all_give_the_same_course():
    feature = {"type": "Feature", "geometry": SQUARE}
    collection = {"type": "FeatureCollection", "features": [feature]}
    polygon = {"type": "Polygon", "coordinates": [SQUARE["coordinates"]]}
    for shape in (SQUARE, feature, collection, polygon):
        course = Course(shape)
        assert len(course.coords) == 5 and abs(course.length_m - 1000) < 5  # the flat-metre course is within 0.3%
    assert polyline({"type": "Point", "coordinates": [0, 0]}) == []
    assert polyline(None) == []


def test_s_runs_from_the_start_line_and_a_full_lap_wraps_to_zero():
    course = Course(SQUARE, START_LINE)
    # the start line sits at the square's second corner: s=0 there, and the first side is negative
    near_start = course.snap(LAT, D_LON)
    assert near_start == 0.0
    just_before = course.snap(LAT, D_LON * 0.98)  # the first side, against the lap's direction
    assert just_before > 750.0
    after_start = course.snap(LAT + D_LAT * 0.1, D_LON)  # a tenth up the second side
    assert 0.0 < after_start < 50.0
    # off the course entirely: no s
    assert course.snap(LAT + 1.0, 0.0) is None


def test_three_laps_split_at_the_start_line_with_the_partial_ends_marked():
    course = Course(SQUARE, START_LINE)
    # from half a side before corner 1: 550 m to the line, then two full laps (1000 m
    # each) and a bit more — 104 s at 25 m/s crosses the line three times
    driving = list(range(-12, 92))
    laps = session_laps(rows(driving), course, 1, "square", "s1", "d1")
    summaries = lap_summaries(laps)
    assert [s["complete"] for s in summaries] == [False, True, True, False]
    full = [s for s in summaries if s["complete"]]
    assert all(abs(s["duration_s"] - 40.0) < 1.5 for s in full)  # 1 s rows: the wrap lands between two
    assert summaries[1]["lap_number"] == 2 and summaries[2]["lap_number"] == 3


def test_delta_time_and_sectors_on_two_laps():
    course = Course(SQUARE, START_LINE)
    # each drive crosses the line twice, so its middle chunk is a full lap
    fast = rows(range(0, 64), speed_mps=25.0)   # a 40 s lap
    slow = rows(range(100, 220), speed_mps=15.0)  # a ~67 s lap, after the fast one
    laps = session_laps(fast + slow, course, 1, "square")
    summaries = lap_summaries(laps)
    # the fast tail and the slow lead-in merge into one chunk across the 36 s pause between
    # the drives; the gap rule keeps it from counting as a lap
    assert [s["complete"] for s in summaries] == [False, True, False, True, False]
    complete = [lap for lap in laps if lap.lap_number in {s["lap_number"] for s in summaries if s["complete"]}]
    trace = delta_trace(laps, complete[0], complete[1], step_m=100.0)
    assert trace and trace[-1]["delta_s"] > 20.0  # the slow lap ends well behind
    assert all(0.0 <= p["s_m"] <= 1000.0 for p in trace)
    sectors = sector_stats(complete[0], divisions=4)
    assert [s["name"] for s in sectors] == ["sector 1", "sector 2", "sector 3", "sector 4"]
    assert all(s["entry_speed_kph"] == 90.0 and s["duration_s"] > 0 for s in sectors)
    assert abs(sum(s["duration_s"] for s in sectors) - complete[0].duration_s) < 2.0
