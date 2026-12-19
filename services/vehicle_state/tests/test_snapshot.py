from app.roles import apply_roles
from app.snapshot import CanSample, FrameData, GpsFix, ImuSample, build_rows

BASE = 1_793_743_684_000_000
ROLES = {
    "speed_kph": {"signal": "VehicleSpeed", "unit": "mph"},
    "oil_temp_c": {"signal": "EngineOilTemp", "unit": "degF"},
    "brake_on": {"signal": "BrakePedalPressed"},
    "rpm": {"signal": "EngineRPM"},
    "prndl": {"signal": "PRNDL", "map": {"1": "P", "2": "R", "4": "D"}},
    "wheel_fl_kph": {"signal": "FLWheelSpd"},
    "wheel_rr_kph": {"signal": "RRWheelSpd"},
}


def frame(**kw) -> FrameData:
    return FrameData("s1", "phone-1", BASE, **kw)


def test_roles_convert_units_and_leave_unmapped_roles_empty():
    out = apply_roles(ROLES, {"VehicleSpeed": 10.0, "EngineOilTemp": 212.0, "BrakePedalPressed": 1})
    assert round(out["speed_kph"], 4) == 16.0934
    assert round(out["oil_temp_c"], 6) == 100.0
    assert out["brake_on"] is True
    assert out["rpm"] is None and out["gear"] is None  # signal absent / role unmapped
    assert apply_roles(ROLES, {"PRNDL": 4.0})["prndl"] == "D"
    assert apply_roles(ROLES, {"PRNDL": 3.0})["prndl"] is None  # a code the map leaves out
    # the wheel-speed roles: mapped and present, mapped and absent, and unmapped, all read leniently
    assert out["wheel_fl_kph"] is None and out["wheel_rr_kph"] is None
    wheels = apply_roles(ROLES, {"FLWheelSpd": 32.0, "RRWheelSpd": 32.5})
    assert wheels["wheel_fl_kph"] == 32.0 and wheels["wheel_rr_kph"] == 32.5
    assert wheels["wheel_fr_kph"] is None and wheels["wheel_rl_kph"] is None  # roles unmapped


def test_one_second_interval_gives_one_row_with_last_values_and_stats():
    f = frame(
        can=[CanSample(BASE + 900_000, {"EngineRPM": 2000.0}), CanSample(BASE + 100_000, {"EngineRPM": 1000.0}),
             CanSample(BASE + 500_000, {"VehicleSpeed": 30.0})],
        gps=[GpsFix(BASE + 200_000, {"latitude": 1.0, "longitude": 2.0, "num_sats": 9}),
             GpsFix(BASE + 700_000, {"latitude": 1.5, "longitude": 2.5, "num_sats": 10})],
        imu=[ImuSample(BASE + i * 20_000, {"x": i, "y": 0.0, "z": 9.8}, {"x": 0.0, "y": 0.0, "z": -i}) for i in range(50)],
        imu_filled=2, dbc="impala",
    )
    carry = {}
    [row] = build_rows(f, 1_000_000, carry, ROLES, complete=True)
    assert row["frame_base_us"] == BASE and row["t"].timestamp() * 1e6 == BASE
    assert row["rpm"] == 2000.0  # the latest, though it arrived first
    assert row["signal_stats"]["EngineRPM"] == [1000.0, 2000.0, 1500.0, 2]
    assert (row["lat"], row["lon"], row["num_sats"], row["gps_fixes"]) == (1.5, 2.5, 10, 2)
    assert row["imu_samples"] == 50 and row["imu_filled_in_frame"] == 2
    assert row["accel_mean"]["x"] == 24.5 and row["accel_min"]["x"] == 0 and row["gyro_min"]["z"] == -49
    assert row["carried"] == {} and row["dbc"] == "impala" and row["complete"] is True
    assert carry["EngineRPM"] == (2000.0, BASE + 900_000)


def test_signals_not_seen_are_carried_forward_with_their_age():
    carry = {"Odometer": (12345.0, BASE - 2_500_000)}
    [row] = build_rows(frame(can=[CanSample(BASE + 10, {"EngineRPM": 900.0})]), 1_000_000, carry, ROLES, True)
    assert row["signals"] == {"Odometer": 12345.0, "EngineRPM": 900.0}
    assert row["carried"] == {"Odometer": 3500}  # ms from last seen to the interval end
    assert "Odometer" not in row["signal_stats"]


def test_sub_second_intervals_split_the_frame():
    f = frame(can=[CanSample(BASE + 50_000, {"EngineRPM": 800.0}), CanSample(BASE + 250_000, {"EngineRPM": 900.0})],
              gps=[GpsFix(BASE + 150_000, {"latitude": 1.0})])
    rows = build_rows(f, 100_000, {}, ROLES, True)
    assert len(rows) == 10
    assert [r["rpm"] for r in rows[:4]] == [800.0, 800.0, 900.0, 900.0]
    assert rows[1]["carried"] == {"EngineRPM": 150}
    assert [r["gps_fixes"] for r in rows[:3]] == [0, 1, 0]
    assert rows[0]["accel_mean"] is None and rows[0]["imu_samples"] == 0


# --- road-quality columns (docs/plans/2026-12-19-road-quality.md, 1a) ---------------------

def imu_frame(accels, quats=None, step_us=20_000):
    """One frame of IMU samples on a step_us grid; quats[i] (or None) rides on sample i."""
    quats = quats or [None] * len(accels)
    return frame(imu=[ImuSample(BASE + i * step_us, {"x": a[0], "y": a[1], "z": a[2]}, {"x": 0.0, "y": 0.0, "z": 0.0}, q)
                      for i, (a, q) in enumerate(zip(accels, quats))])


def test_sustained_g_drops_out_and_only_the_shaking_is_kept():
    # braking at a steady 3 m/s² while the road shakes the car up and down by ±1 m/s²
    [row] = build_rows(imu_frame([(3.0, 0.0, 1.0 if i % 2 else -1.0) for i in range(50)]), 1_000_000, {}, ROLES, True)
    cov = row["accel_cov"]
    assert cov["xx"] == 0.0 and cov["zz"] == 1.0
    assert cov["xy"] == cov["xz"] == cov["yz"] == cov["yy"] == 0.0


def test_the_vertical_axis_can_be_chosen_later_from_the_covariance():
    # the dongle sits tilted: the car's vertical is (0, 0.6, 0.8) in the sensor frame
    u = (0.0, 0.6, 0.8)
    amp = [((i * 7) % 11 - 5) * 0.3 for i in range(50)]  # uneven bumps
    [row] = build_rows(imu_frame([(0.5, a * u[1], a * u[2]) for a in amp]), 1_000_000, {}, ROLES, True)
    c = row["accel_cov"]
    sigma = [[c["xx"], c["xy"], c["xz"]], [c["xy"], c["yy"], c["yz"]], [c["xz"], c["yz"], c["zz"]]]
    var_u = sum(u[i] * sigma[i][j] * u[j] for i in range(3) for j in range(3))
    mean = sum(amp) / len(amp)
    assert abs(var_u - sum((a - mean) ** 2 for a in amp) / len(amp)) < 1e-9
    hit = max(abs(p["x"] * u[0] + p["y"] * u[1] + p["z"] * u[2]) for p in row["accel_peaks"])
    assert abs(hit - max(abs(a - mean) for a in amp)) < 1e-9


def test_a_pothole_is_the_peak_with_when_in_the_second_it_hit():
    accels = [(0.0, 0.0, 0.2 if i % 2 else -0.2) for i in range(50)]
    accels[37] = (0.4, -0.3, 8.0)  # the hit, 740 ms into the second
    [row] = build_rows(imu_frame(accels), 1_000_000, {}, ROLES, True)
    peak, mean_z = row["accel_peaks"][0], (8.0 + 0.2 * 24 - 0.2 * 25) / 50  # sample 37 (odd) replaced one of the 25 +0.2s
    assert peak["ms"] == 740
    assert abs(peak["z"] - (8.0 - mean_z)) < 1e-9 and abs(peak["x"] - (0.4 - 0.4 / 50)) < 1e-9


def test_up_comes_from_the_quaternions_and_samples_without_one_are_skipped():
    level = {"w": 1.0, "x": 0.0, "y": 0.0, "z": 0.0}
    s = 0.7071  # rolled 90° about the sensor's x: world up is the sensor's +y
    rolled = {"w": s, "x": s, "y": 0.0, "z": 0.0}
    quiet = [(0.0, 0.0, 0.0)] * 50
    [row] = build_rows(imu_frame(quiet, [level if i % 5 == 0 else None for i in range(50)]), 1_000_000, {}, ROLES, True)
    assert row["imu_up"] == {"x": 0.0, "y": 0.0, "z": 1.0}
    # int16 quaternions are not exactly unit length: normalised before use
    scaled = {k: v * 0.98 for k, v in rolled.items()}
    [row] = build_rows(imu_frame(quiet, [scaled if i % 5 == 0 else None for i in range(50)]), 1_000_000, {}, ROLES, True)
    up = row["imu_up"]
    assert abs(up["x"]) < 1e-6 and abs(up["y"] - 1.0) < 1e-6 and abs(up["z"]) < 1e-4
    [row] = build_rows(imu_frame(quiet), 1_000_000, {}, ROLES, True)
    assert row["imu_up"] is None  # firmware or a frame without the rotation vector


def test_sub_second_intervals_get_their_own_spread_and_too_few_samples_get_none():
    accels = [(0.0, 0.0, float(i % 5)) for i in range(50)]
    quats = [{"w": 1.0, "x": 0.0, "y": 0.0, "z": 0.0} if i % 5 == 0 else None for i in range(50)]
    rows = build_rows(imu_frame(accels, quats), 100_000, {}, ROLES, True)
    assert len(rows) == 10 and all(r["imu_samples"] == 5 for r in rows)
    assert all(r["accel_cov"]["zz"] == 2.0 for r in rows)  # var(0..4) about each interval's own mean
    assert rows[3]["accel_peaks"] == [{"x": 0.0, "y": 0.0, "z": -2.0, "ms": 0}]  # the first of the farthest pair, once
    assert all(r["imu_up"] == {"x": 0.0, "y": 0.0, "z": 1.0} for r in rows)
    [row] = build_rows(imu_frame([(1.0, 2.0, 3.0)]), 1_000_000, {}, ROLES, True)
    assert row["imu_samples"] == 1 and row["accel_cov"] is None and row["accel_peaks"] is None


def test_a_vertical_hit_survives_a_bigger_sideways_jolt_in_the_same_second():
    accels = [(0.0, 0.0, 0.0)] * 50
    accels[15] = (0.0, 0.0, 3.0)  # the pothole, 300 ms in
    accels[30] = (4.0, 0.0, 0.0)  # the dongle rattling sideways, bigger, 600 ms in
    [row] = build_rows(imu_frame(accels), 1_000_000, {}, ROLES, True)
    peaks = row["accel_peaks"]
    assert peaks[0]["ms"] == 600  # the norm peak is the rattle
    assert max(abs(p["z"]) for p in peaks) > 2.9 and any(p["ms"] == 300 for p in peaks)


def test_a_hit_along_a_tilted_up_is_kept_exactly():
    q = {"w": 0.9239, "x": 0.3827, "y": 0.0, "z": 0.0}  # rolled 45° about the sensor's x
    up = (0.0, 0.7071, 0.7071)  # so world up lies halfway between the sensor's y and z
    accels = [(0.0, 0.0, 0.0)] * 50
    accels[10] = (0.0, 2.0 * up[1], 2.0 * up[2])  # a 2 m/s² hit straight along up
    accels[20] = (0.0, 2.6, -0.4)  # bigger along y and in norm, little along up
    [row] = build_rows(imu_frame(accels, [q if i % 5 == 0 else None for i in range(50)]), 1_000_000, {}, ROLES, True)
    u = row["imu_up"]
    assert abs(u["x"]) < 1e-6 and abs(u["y"] - up[1]) < 1e-3 and abs(u["z"] - up[2]) < 1e-3
    mean = [sum(a[i] for a in accels) / 50 for i in range(3)]
    expected = sum((accels[10][i] - mean[i]) * (u["x"], u["y"], u["z"])[i] for i in range(3))
    along = max(abs(p["x"] * u["x"] + p["y"] * u["y"] + p["z"] * u["z"]) for p in row["accel_peaks"])
    assert abs(along - expected) < 1e-9
    assert any(p["ms"] == 200 for p in row["accel_peaks"])
