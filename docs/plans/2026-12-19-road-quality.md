# Road quality: how rough a road is, from the dongle IMU

Status: **step 1 in progress** (2026-12-19). 1a and 1b are done: vehicle-state `20261219-road-v1` is
deployed and all 51 drives are back-filled. 1c's `road.py` is written and calibrated with starting
values. The anchor check passed on 2026-12-20 and the bands stay as they are. 1d and 1e are live
since 2026-12-20 (registry and drive-summary `20261220-road-v1`, migration 0013; all 51 summaries
on metrics 9), with a per-car road scale the user asked for. The EcoSport's scale is set (2.4, the
user's OK, 2026-12-20). 1f is released as CANStream 0.9.0 (canstream PR #13, 2026-12-20), with a road
scale dialog and the map gesture fix the user raised, and passed the phone check the same day. Step 1
now waits only on check 4 (hits against places the user knows). Steps 2 and 3 are an
outline only: ask before starting them. Pattern followed: the G-force route view (CANStream 0.7.0,
`services/drive_summary/app/gforce.py`) and the corner plan (`2026-12-12-corner-and-lap-metrics.md`).

Provenance: **✅** checked on our data, **📋** planned, **⚠ unverified** not checked.

## Why

The user wants to see how rough each stretch of road is, rated on 5 levels. The dongle's BNO085
already sends what that needs, but the per-second rows keep too little of it.

## What we have (checked 2026-12-19)

- ✅ The dongle firmware sends linear acceleration and calibrated gyro at 50 Hz and the game rotation
  vector at 10 Hz (`kImuReportMs`, `kImuRvReportMs` in `can-dongle-firmware`). CANStream puts every
  sample in its frame (`FrameAssembler.kt`). kreceiver adds the quaternion to every 5th IMU record
  as `payload.quaternion` (`ingest/kreceiver/kreceiver_proto/receiver_app.py`, present since at
  least 2026-11-07). The Parquet archive keeps each record's `payload_json` as published.
- ✅ `vehicle_state` keeps only the per-second mean, min and max of each sensor axis
  (`snapshot.py` `_axis_stats`) and drops the quaternion (`frames.py` builds
  `ImuSample(t_us, accel, gyro)`).
- ✅ **The road shows through even the crude per-second data.** This was a read-only pass over
  `telemetry.vehicle_state` (51 drives with IMU, 67k rows). The vertical axis was taken as the sensor
  axis with the most gyro energy while moving. It was dominant (≥ 0.9 of the total) on 46 drives,
  and the other 5 were skipped. Bumpiness was that axis's max − min within the second, divided by
  the drive's median for its 15 km/h speed band. Only rows at ≥ 30 km/h with ≥ 40 IMU samples
  counted. The results below compare different drives over the same grid cell (Spearman rank
  correlation):

  | Cell | Pass pairs | Same cell, different drives | Cells shuffled | Different vehicles |
  |---|---|---|---|---|
  | 50 m | 10,704 | 0.49 | −0.00 | 0.34 |
  | 100 m | 6,327 | 0.52 | 0.00 | 0.38 |
  | 200 m | 4,088 | 0.62 | −0.01 | 0.46 |

- ✅ **Speed and road are confounded in a per-speed curve.** The Impala's median vertical max − min
  by speed is not monotonic: 4.3 m/s² at 60–80 km/h, 3.7–4.0 at 80–100 and 6.7 at 110–130. Most
  of its 110–130 km/h rows come from a few roads, so a "typical for this speed" curve would rate a
  uniformly rough highway as average. Fitted instead from the **same 100 m cell driven at different
  speeds** (Impala, 3,862 pass pairs with speeds ≥ 15% apart): bumpiness ∝ speed^0.59 (least
  squares), ^0.63 (median of slopes).
- ⚠ The BNO085 linear-acceleration fade
  (`docs/notes/bno085-linear-accel-fades-on-sustained-g-use-speed-x-signed-.md`) is a seconds-long
  effect. Bumps are well above 1 Hz, and taking out each second's own mean sidesteps the fade. This
  is consistent with the repeatability above but has not been tested on its own.
- ⚠ Unknown whether the BNO085 low-pass filters before its 50 Hz output. Aliasing would add
  noise, not signal tied to a location.
- ⚠ The dongle hangs in the OBD port and can rattle on its connector. On the Impala the
  repeatability says the rattle doesn't drown the road. Other cars are unknown.

## Step 1: a road rating on a drive's route

### 1a. vehicle_state keeps what a rating needs, independent of the mount

New columns per row, from the interval's IMU samples:

| Column | Content |
|---|---|
| `accel_cov` jsonb | `{xx, yy, zz, xy, xz, yz}`: covariance of linear acceleration about the interval's own mean, (m/s²)². For any unit axis u, the variance along u is uᵀΣu, so the vertical axis can be chosen later, per drive. Taking out the interval mean is the high-pass (roughly 1 Hz at 1 s rows). |
| `accel_peaks` jsonb | `[{x, y, z, ms}]`: candidate hardest hits, each a sample's deviation from the interval mean with its offset in ms from the row's `t`. The candidates are the sample farthest from the mean overall, the one farthest along each sensor axis, and the one farthest along `imu_up`, de-duplicated. `max |u · peak|` over them is exact for u along a sensor axis or `imu_up`, and a lower bound in between. A single overall peak would lose a vertical pothole to a bigger sideways jolt in the same second (code review, 2026-12-19). |
| `imu_up` jsonb | `{x, y, z}`: the mean world-up vector of the interval's quaternions in the sensor frame (`ux = 2(qx·qz − qw·qy)`, `uy = 2(qy·qz + qw·qx)`, `uz = 1 − 2(qx² + qy²)`, `docs/hardware/bno085_9dof_imu.md`), normalised. Null when the interval has no quaternion. |

`frames.py` reads `payload.quaternion` into `ImuSample` (optional field). The store's existing
`ADD COLUMN IF NOT EXISTS` path adds the columns. Older rows stay null until back-filled.

### 1b. Back-fill from the archive

`rerun` reuses vehicle_state's row code (`services/rerun/app/reuse.py`). After the new
vehicle_state image is built, run it report-only over every drive, then with `--apply`.

✅ Done 2026-12-19 with rerun `20261219-road-v1`, as one-off Jobs:
- Report-only over all 51 drives: no refusals, so every archive was complete. 50 drives kept their
  row, speed and RPM counts. The F-150 drive `1795630967022` would gain speed and RPM, because its
  vehicle got a DBC on 2026-11-28 and the drive was never re-run.
- Applied first to one Impala drive (`1796837396340`). 23,364 values of the stored columns
  (speeds, GPS, accel and gyro stats) were identical before and after; only the new columns
  changed.
- Applied to 43 more drives: every Impala drive, the two of vehicle 8, and the drives of the
  vehicles without a DBC. Counts unchanged on all of them. 44 drives now carry the columns, and
  every interval with at least two IMU samples has them, `imu_up` included: all 44 had quaternions.
- Seven drives were held back first, because their DBC changed after they were decoded: six
  EcoSport drives and the F-150 drive. Re-run at the user's go the same day. The six EcoSport
  drives came out identical, rows and summaries alike, apart from the new columns. The F-150
  drive gained CAN speed, RPM, gear and wheel speeds on its 281 rows and one more row, and its
  summary gained the CAN distance, gears and corners.

### 1c. `road.py`: pure, in drive_summary and the registry, with a copy test like `gforce.py`

- **Vertical axis per drive:** the median `imu_up` over moving rows when enough rows have one.
  Otherwise use the yaw axis from `gforce.g_forces` (`GForces.yaw_axis`; its sign doesn't matter
  here). With no axis there is no rating, and the chip is hidden, as G-force does.
- ✅ **Frame check** (2026-12-19, `frame_check` over the back-filled rows): the median `imu_up`
  over moving rows against the gforce yaw axis. Over 42 drives the median angle is 3.0° and the
  largest is 5.2°. That includes three mounts tilted 31–45° from level, where the other quaternion
  convention would land tens of degrees off. Two drives have no yaw axis to compare: one is 90 s
  long, and one Impala drive never confirms its axis from GPS headings. The signed yaw axis points
  down (a right turn is about −up), as expected. Within a drive, each row's own `imu_up` wanders
  up to 9–13° from the drive median at p95: the fusion tilts under sustained g. So use the drive
  median, not each row's own `imu_up`.
- **Per row:** `vert_peak = max |u · peak|` over `accel_peaks`, the hardest vertical jolt.
  `vert_rms = sqrt(uᵀ Σ u)` was the plan, but the peak repeats better. ✅ Measured on the Impala,
  2026-12-19, on the same rows and the same pairs of drives over the same cell (Spearman). Each
  measure is divided by (speed/50)^k with its own k:

  | Measure | per row, 50 / 100 / 200 m | smoothed ±50 m, 50 / 100 / 200 m |
  |---|---|---|
  | `vert_rms` (k 0.67) | 0.41 / 0.39 / 0.44 | 0.44 / 0.41 / 0.43 |
  | `vert_peak` (k 0.62) | 0.47 / 0.47 / 0.55 | 0.53 / 0.49 / 0.52 |
  | max − min on the dominant axis (k 0.63) | 0.46 / 0.46 / 0.54 | 0.51 / 0.48 / 0.51 |
  | feasibility measure (max − min ÷ the drive's speed-bin median), 100 m | 0.39 | |

  ⚠ Why the RMS does worse is a hypothesis. Above 100 km/h it jumps (median 0.89 → 1.58 m/s²) and
  the peak-to-RMS ratio falls from 2.4 to 2.1. A steady shake, such as wheel imbalance, would do
  that, and the road wouldn't explain it. The engine isn't it: stationary rows have a median of
  0.11 m/s².
- **Index:** `vert_peak / (speed_kph / 50)^k` with ✅ k = 0.62, re-fitted on `vert_peak` over
  2,365 same-cell pairs at least 25% apart in speed: 0.63 by least squares, 0.61 by median. The
  index reads as the jolt felt at 50 km/h.
- **Rated rows:** ≥ 30 km/h and ≥ 40 IMU samples. Slower rows get no rating (stop-and-go, parking,
  speed bumps taken slowly) and are drawn grey.
- **Smoothing:** each row's colour is the median index over ±50 m of distance along the route.
  100 m cells repeat better than 50 m ones on the crude measure (0.52 against 0.49).
- **Levels 1–5:** Smooth, Good, Fair, Rough, Very rough. ✅ Starting bands (`BANDS_VERSION` 1): the
  quintiles of the smoothed index over the Impala's 1,256 rated km, so each level starts at about
  a fifth of the distance. Levels 2–5 start at 1.33, 1.73, 2.16 and 2.70 m/s². ✅ Kept after
  the anchor check (check 3, 2026-12-20). A later change bumps `BANDS_VERSION`, and summaries
  recompute.
- **Hits (pothole markers):** rows at 20 km/h or more where `vert_peak` ≥ P and ≥ m × the median
  `vert_peak` of the other rows within ±100 m. Only rows at 20 km/h or more count as the road
  around, because a stop's idle rows all sit at one distance and would pull the median down. At
  least two such rows are needed. A jolt felt in two neighbouring rows, under 1 s apart, counts
  once. ✅ Starting values P = 0.8 g and m = 2, from a grid of P 0.3–0.8 g × m 2–3 on the Impala.
  They give the sharpest split: 732 hits, 0.05 per km on Smooth stretches, then 0.11, 0.31, 0.52,
  and 1.90 on Very rough. 📋 Check 4 below tunes them. A hit's location
  is interpolated in time between the GPS fixes either side of the peak. vehicle_state keeps a
  row's last fix without its time, so the fix time is estimated from `gps_fixes`: mid-row at
  1 Hz, near the end at 10 Hz (code review, 2026-12-19). Speed bumps, rail
  crossings and expansion joints count as hits too: they are things the car hit.
- **Vehicles:** one baseline, the Impala with its dongle mounted as in December 2026 (37 of the 51
  drives), where K, the bands and the hits were set. ✅ It matters: the median smoothed index is
  1.94 on the Impala (1,256 km) and 0.71 on the EcoSport (108 km), so the EcoSport reads mostly
  Smooth.
- **Road scale per car** (added 2026-12-20 at the user's ask): a factor that multiplies a car's
  vertical peaks before anything else, so its index, levels and hits are on the baseline. It is
  kept per vehicle from a date (registry `vehicle_road_scales`, migration 0013). A drive uses the
  latest one from on or before its start, and 1.0 without one. A new mount or sensor (the planned
  hard mount and ICM-42688) starts a new entry, and older drives keep theirs. Entries are added
  or changed one at a time (`POST /api/app/vehicles/{id}/road-scales`, keyed by the time) and
  deleted by id, so adding one can't drop the others (code review, 2026-12-20). 1f gives the app a
  screen for it. drive-summary
  recomputes the summaries a change affects; the route reads the scale when it is fetched. ✅ Set
  2026-12-20 for the EcoSport only: 2.4 from 2026-11-24 00:00 UTC (the app shows the same instant
  in local time); all 7 of its summaries had recomputed on it within 90 s. A car's value comes from roads it shares with the baseline: step 2's cells, or
  a drive over the same roads. ✅ First estimate (2026-12-20, 100 m cells, each car's median of
  its drives' cell means): the EcoSport (vehicle 5, 7 drives) shares 540 cells (about 54 km) with the Impala. They rank
  those cells alike (Spearman 0.71), and the Impala reads 2.42 times the EcoSport (interquartile
  range 2.12–2.80). So a scale of about 2.4 would put the EcoSport on the baseline. The other
  cars share too little road with the Impala yet (0–18 cells). The −0.26 between cars in check 2
  pools pairs of drives from two cars that read at different levels; it is not disagreement
  about which stretches are rough.

### 1d. drive_summary metrics 9

A `road` block: where the axis came from (`quaternion`, `yaw` or none), rated km, km per level,
the roughest 500 m (start and end `s`, location, mean level), the hits
(`[{s, lat, lon, peak_g, kph}]`), and k and the band version. Bumping `VERSION` recomputes every
drive. ✅ Written 2026-12-20, with the scale, the bands and the median smoothed index too; the
roughest 500 m is `{start_s, end_s, length_m, lat, lon, mean_rough, level}`. Over the 51
exported drives it reproduces the anchor map: on the Impala, 254, 249, 252, 249 and 252 km per
level and 732 hits. The slowest drive took 0.37 s.

### 1e. Registry route

Add `road` (1–5 or null) and `rough` (the smoothed index, 2 dp) to `TRACK_COLUMNS` in `fetch_track`
(`services/registry/app/services/sessions.py`), computed by the same `road.py`. The summary
endpoint passes the block through unchanged. ✅ Written 2026-12-20, on the drive's road scale. The
app reads the route's columns and the summary by name, so the current app ignores the new
ones.

### 1f. CANStream 0.9.0, by PR

- `RouteTrack.kt`: a `ROAD("Road")` colouring with 5 bands from green to red, and grey for
  unrated rows. The chip is hidden when the route has no `road` values (an older registry or an
  unrated drive).
- Hit markers on the route, like the corner markers. Tapping one shows e.g. "Hit · 0.6 g · 38 mph".
- The tapped-moment panel shows e.g. "Road 4 of 5 · Rough · 43 mph".
- The summary details show rated distance per level and the hit count.
- Cached routes are fetched again once to pick up the new columns, as in 0.7.0.
- ✅ Released 2026-12-20 as CANStream 0.9.0 (canstream PR #13). Changes from the list above: hit markers show only
  while the Road chip is selected (they are road information, and about 14 a drive would crowd the
  corner markers); the legend has a grey "not rated" entry; the summary details give each level's
  share of the rated distance; a road scale dialog (Settings › Vehicles › Edit › Road scale) adds,
  changes and removes entries one at a time. Also in it: the session and track maps keep every
  gesture that starts on them (the user found they panned only sideways inside the scrolling
  page).

## Checks before step 1 counts as done

1. The `imu_up` against yaw-axis agreement from 1c, moving it from ⚠ to ✅.
2. The new index repeats across drives at the same 100 m cell at least as well as the crude 0.52.
   If it doesn't, the change made it worse: stop and look. ✅ 2026-12-19, after a look. The 0.52
   came from a different subset of drives. On the same rows and pairs, the feasibility measure
   scores 0.39 and the new index 0.47 per row, 0.49 smoothed (the table in 1c). Pairs of drives
   in different cars correlate negatively on the shared scale (−0.26 per row), as the EcoSport
   difference above predicts.
3. **Anchor check with the user, before the app work:** a one-off map of every back-filled drive,
   coloured by the starting bands. The user names stretches they know, from smooth to awful, and
   the bands move until those stretches land where the user would put them. Record the bands and
   the date here. 📋 Map made 2026-12-19, outside the repo because it holds locations: 100 m
   stretches, every drive and the hits. The user can mark a stretch with the level they'd give it,
   or a hit as real or not, and copy their answers back. ✅ 2026-12-20: the user judged the map
   right overall and confirmed 8 stretches from memory on the level shown: 2 Smooth, 2 Good and
   4 Very rough. Two other answers that differed were mis-clicks, not corrections. None of the 8
   was Fair or Rough, so the middle edges have no anchor yet. Bands v1 kept. The answers are kept
   outside the repo.
4. Hits checked against places the user knows (a pothole, a rail crossing). Not done yet: no
   hits were marked on the map (2026-12-20).
5. On the phone, on a real drive: chip, colours, markers, tap readout and summary. Add a CHANGELOG
   note, as for 0.7.0 and 0.8.0. ✅ 2026-12-20 on the released 0.9.0, a December Impala drive and a
   November EcoSport drive: colours and legend, hits (tap readout, larger when selected, hidden by
   another chip), the tapped moment's road line, the summary's road lines and the EcoSport's ×2.4
   line, and the road scale dialog read-only (its entry, the empty state, inline validation). The
   user confirmed the map gestures. Dialog writes were not run on the phone: each recomputes real
   summaries. CHANGELOG note: canstream PR #14.

## Order of work and checkpoints

1. vehicle_state: the columns, the quaternion parse and tests, then image and deploy. New drives
   fill from then on.
2. rerun back-fill: report-only first, then `--apply`.
3. `road.py` and calibration (k, bands, hits, the map). **Checkpoint with the user:** the numbers
   and the anchor check.
4. drive_summary metrics 9 and the registry column: images, deploy and Argo refresh. Summaries
   recompute on their own.
5. CANStream 0.9.0: PR, CI release, install, phone check. Done 2026-12-20.

## Later steps (outline only; ask first)

- **Step 2, a road map across drives:** 50–100 m cells keyed by location and direction of travel.
  A cell's rating is the median of its passes, and the pass count is its confidence. Includes the
  per-car scale from stretches shared with the Impala, and an app map screen showing every road
  driven.
- **Step 3, optional:** snap cells to OpenStreetMap ways for summaries by named road, a live
  roughness readout on the Drive screen, and a comparison with a public road-condition dataset if
  one covers these roads.
