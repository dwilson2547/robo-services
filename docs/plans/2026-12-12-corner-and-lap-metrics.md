# Corner metrics: the bridge from drive summaries to racing analytics

Status: **proposed** (2026-12-12). **Steps 1–4 are built** (2026-12-12/13, metrics 8: `corners`
and `braking_events` in the summary with the yaw fit kept in `quality`, the wheel-slip reference
(the Impala's wheel-speed roles mapped, the columns in vehicle_state, all its drives rerun'd from
the archive), and the lap metrics under `/api/app` — lap list, delta-time and sectors from the
session's rows snapped to its track's geometry, `services/registry/app/services/track_metrics.py`).
Calibrated on the 48 drives then in vehicle_state: 0.15 g with the 2 s / 5° guards gives 364
corners, median 5 per drive; corner direction agrees the GPS heading on 357 of 362 signed corners
(the 5 disagreements are the known 1–3 s phone-heading lag). No drive has a track yet, so the lap
metrics are verified on a synthetic square course (`test_track_metrics.py`); the phone-side
rendering of laps is still to build when a track drive exists. It sits on the drive-summary
metrics version 5 (`services/drive_summary/app/metrics.py`), the g-force work of 2026-12-11
(`docs/notes/bno085-linear-accel-fades-on-sustained-g-use-speed-x-signed-.md`) and the phone's
G-force route view (CANStream 0.7.0). Long-term intent: `pipelines.md` (the metrics tiers) and the
race-logger plans.

Provenance: **✅** checked on our data, **📋** planned, **⚠ unverified** not checked on our hardware.

## Why

Racing metrics (corner speed, best line, lap comparisons) feel far off because the experimental
race pipelines (`derivations/` Flink jobs, `/api/analytics`) are a separate pre-sessions universe:
lap boundaries are a 40 m geofence, not an `s`-wrap; no `lap_id`/`(lap_id, s)` index exists; the
nearest-segment track snap has no continuity constraint. Nothing there is on the critical path.

The production path is closer than it looks: vehicle_state's 1 s rows already carry CAN speed, GPS,
and **signed lateral g = speed × signed yaw rate** (validated vs GPS at r=0.96–0.99, slope 1.00),
served to the phone per route point. The bridges below are a metrics-version bump, a roles
addition, and a data-source swap — no new infrastructure on the critical path.

A constraint on test data: today's drives are street drives; the driver will not generate track-grade
cornering in a neighborhood. Thresholds must be chosen so street drives produce useful corners now,
and the same code serves friends' dongles at real tracks later (the dongle rollout is the fix for
test data, not looser analysis).

## Step 1 — metrics v6: the corner list (drive_summary)

`metrics.py` counts cornering runs past 0.40 g (`THRESHOLDS_G["sharp_cornering"]`, `events`) but
throws the runs away. Emit them instead. Per corner:

| Field | From |
|---|---|
| start/end time | run boundaries in the sorted rows |
| direction | sign of `lat_g` (+ right / − left) when `gf.signed` |
| entry/exit speed | `speed_kph` at run start/end |
| apex speed | min `speed_kph` in the run |
| peak lateral g | max abs `lat_g` in the run |
| heading change | `heading_deg` end − start (shortest signed difference) |
| location | midpoint lat/lon |
| duration | run length × interval |

Same for braking (`lon_g` runs) — locations and peaks, not just counts.

**Threshold.** 0.40 g is the "sharp cornering" *event* threshold and is too high for corner
*detection*: a sane street corner at 40 km/h is ~0.2–0.3 g. Use a separate
`CORNER_LAT_G` (candidate: **0.15 g**, 📋 calibrate before shipping: pick the value that gives a
sane corner count across the existing 48 summarized drives — one threshold, street and track).
Keep `events` thresholds unchanged so the event counts don't shift meaning between versions.
A corner with a too-low floor can be dropped by duration/heading-change guards (e.g. ignore runs
under ~2 s or under ~5° of heading change, 📋 calibrate).

Rides the existing `session_summaries` JSONB; bumping `VERSION` recomputes every historical drive
automatically (`drive_summary/app/main.py` PENDING query). The registry's summary endpoint serves
it; the phone adds tappable corner markers on the existing route view. Constraints that are
already true and accepted: 1 s resolution (boundaries quantize), entry/exit speeds inherit the
~5% CAN speed over-read, and runs below `LATERAL_MIN_KPH` (10 kph parking twirl) never produce
lateral g anyway.

## Step 2 — persist the yaw-axis fit (drive_summary)

`gforce.py` fits the yaw axis and its sign per drive; the sign can flip between drives. Record
`yaw_axis` and `signed` in the summary's `quality` block (a copy lives in the route row source,
`services/registry/app/services/sessions.py` `TRACK_COLUMNS` path) so corner directions are
comparable across drives and a drive can be flagged when its lateral is unsigned magnitudes.

## Step 3 — wheel speeds as first-class roles (vehicle_state)

The Impala already decodes all four wheel speeds — no CAN work needed:

- ✅ `0x348` (840) `EBCMWheelSpdFront` FL/FR, `0x34A` (842) `EBCMWheelSpdRear` RL/RR, 20.5 Hz,
  ×0.03125 km/h, `[verified]` in `can_data/dbc/custom/chevy_impala_2008_hscan.dbc` (r=0.992 vs
  GPS; within 1% of `VehicleSpeed`).
- ⚠ The 110 Hz EBCM wheel-sensor messages `0x0C1`/`0x0C5` in the analysis doc are candidates
  nobody has decoded; a combined-frame `0x17D`/`0x2F9` is a hypothesis from an external source,
  not observed in our captures. Check the captures before believing either.

Today the values land only in `signals` JSONB. Add roles `wheel_fl_kph`, `wheel_fr_kph`,
`wheel_rl_kph`, `wheel_rr_kph` to the registry's DBC roles and `ROLE_COLUMNS`
(`vehicle_state/app/roles.py`, mirrored in `metrics.py`), so they become columns in vehicle_state
and are available to the summary. Not every vehicle has them — NULL where unmapped, like the
other roles.

What this buys immediately:

- **A real slip reference:** driven (front, FWD) vs non-driven (rear) wheel divergence, and wheel
  vs GPS ground speed. Divergence = wheelspin under power or lockup under braking.
- **The IMU-in-slip study the rollout wants:** once friends' track sessions arrive, correlate
  `gyro_mean`/lateral g with wheel-speed divergence events to see what slip looks like in the IMU.
- **A cross-check on CAN speed:** wheel-vs-GPS disagreement localizes the 5% over-read.

Honest limit: vehicle_state rows are 1 s, wheel speeds are 20.5 Hz — sub-second slip transients
are averaged away. For event *detection* and coarse maps that is fine; for real slip analysis,
re-run at `STATE_INTERVAL_MS=100` (already supported, unused) or read the raw topics/Parquet.
That is the later race-logger tier, not this step.

## Step 4 — track-relative metrics in the registry, not Flink

`services/registry/app/services/analytics.py` (`build_lap_series`, `interpolate_*`,
`build_delta_trace`, `build_segment_stats`) is source-agnostic `s`-vs-time math pointed at the wrong
source (the pre-sessions `telemetry.track_position_samples`). Point it at vehicle_state rows keyed
by `session.track_id` against `Track.geometry`/`start_line` — the `fetch_track` path already serves
the route view. New endpoints under the user-scoped `/api/app`, not the unauthenticated
`/api/analytics`.

Gives, in order: lap splits and times, **delta-time vs. reference lap**, **segment/sector stats**
(entry/exit/min speed per `s`-range) — `pipelines.md` Tier 1 as post-session queries at one car,
1 s resolution. Prerequisite: **session→track selection** (step 5 of recording-sessions, still
deferred; auto-match by proximity with a manual override is enough for v1).

Tier 3 follows with no new pipeline: theoretical best lap (stitched segment bests), consistency
(stddev of segment times), driven-line viz (route already colored by speed/g on the phone).

## Step 5 — the experimental tier: keep parked, with a written trigger

The `derivations/` Flink jobs stay parked. Revisit only when a trigger fires:

- A track is actually in play (the dongle rollout) **and** post-session query latency hurts, or
- Sub-second resolution is needed live (traction events at native wheel-speed rate), or
- More than a couple of cars overwhelm the registry.

When that day comes, the first change is the keystone, not new metrics: unify lap identity on `s`
(lap boundary = `s`-wrap crossing; `lap_id` + `(lap_id, s)` index in the Timescale sink), add a
continuity constraint to the track snap (hairpins break nearest-segment), and fix the silent
sample drop on a registry outage. The s-geometry (`matchTrack`/`projectOntoSegment`) and the
idempotent upsert sink are the reusable parts. Real-time driver feedback stays behind the
`pipelines.md` guardrail until post-session is solid.

## Hygiene (do with or before the steps that need them)

- **kreceiver `GpsSection.dt_us` ignored** — phone fix times off by fix-spacing jitter; fix before
  trusting corner *positions* (Step 1 locations, Step 4 `s`).
- **CAN speed ~5% over-read** — a per-vehicle GPS-learned correction is a planned trip-pipelines
  refinement; until then entry/exit speeds read high. Wheel-vs-GPS (Step 3) localizes it.
- **Persist the yaw-axis fit** (Step 2) before comparing corners across drives.

## Build order

1. **metrics v6 corner list** with calibrated `CORNER_LAT_G` (+ braking runs) — the visible win.
2. **Yaw-axis persistence** in the summary quality block.
3. **Wheel-speed roles** → vehicle_state columns; slip reference in the summary
   (max driven-vs-undriven divergence per drive, per braking/acceleration event).
4. **Session→track selection**, then registry analytics on vehicle_state: lap times, delta-time,
   segment stats, served under `/api/app`; phone renders them.
5. Tier 3 extensions (theoretical best, consistency, driven-line) on top of 4.
6. Flink tier: parked, trigger above.
