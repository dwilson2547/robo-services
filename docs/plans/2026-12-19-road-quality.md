# Road quality: how rough a road is, from the dongle IMU

Status: **step 1 in progress** (2026-12-19). 1a and 1b are done: vehicle-state `20261219-road-v1` is
deployed, and 44 of the 51 drives are back-filled. 1c onwards is not started. Steps 2 and 3 are an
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
- **Held back, for the user to decide:** the six vehicle-5 EcoSport drives decoded before
  2026-11-28 15:25 UTC, when that DBC gained brake torque, brake switch and coolant, and the F-150
  drive. Re-running them would also change their decoded signals and summaries, which is outside
  this step. Until then they have no road columns.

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
- **Per row:** `vert_rms = sqrt(uᵀ Σ u)` and `vert_peak = max |u · peak|` over `accel_peaks`.
- **Index:** `vert_rms / (speed_kph / 50)^k` with k = 0.6. k is ✅ measured on max − min; 📋 re-fit
  it on `vert_rms` after the back-fill, the same way (same cell, different speeds). The index reads
  as roughness felt at 50 km/h.
- **Rated rows:** ≥ 30 km/h and ≥ 40 IMU samples. Slower rows get no rating (stop-and-go, parking,
  speed bumps taken slowly) and are drawn grey.
- **Smoothing:** each row's colour is the median index over ±50 m of distance along the route.
  100 m cells repeat better than 50 m ones on the crude measure (0.52 against 0.49).
- **Levels 1–5:** Smooth, Good, Fair, Rough, Very rough. 📋 The starting bands are the quintiles of
  the smoothed index over every rated km on file after the back-fill; the anchor check below then
  tunes them.
- **Hits (pothole markers):** rows where `vert_peak` ≥ P and ≥ m × the stretch's `vert_rms`.
  📋 Set P and m on the back-filled drives so that hits are rare on smooth roads. A hit's location
  is interpolated between the row's fix and the next one using that peak's `ms`. Speed bumps, rail
  crossings and expansion joints count as hits too: they are things the car hit.
- **Vehicles:** step 1 uses a single scale, the Impala's (37 of the 51 drives). Other cars are
  rated on that scale and the summary says so. A per-car scale, from stretches shared with the
  Impala, comes with step 2's cross-drive cells.

### 1d. drive_summary metrics 9

A `road` block: where the axis came from (`quaternion`, `yaw` or none), rated km, km per level,
the roughest 500 m (start and end `s`, location, mean level), the hits
(`[{s, lat, lon, peak_g, kph}]`), and k and the band version. Bumping `VERSION` recomputes every
drive.

### 1e. Registry route

Add `road` (1–5 or null) and `rough` (the smoothed index, 2 dp) to `TRACK_COLUMNS` in `fetch_track`
(`services/registry/app/services/sessions.py`), computed by the same `road.py`. The summary
endpoint passes the block through unchanged.

### 1f. CANStream 0.9.0, by PR

- `RouteTrack.kt`: a `ROAD("Road")` colouring with 5 bands from green to red, and grey for
  unrated rows. The chip is hidden when the route has no `road` values (an older registry or an
  unrated drive).
- Hit markers on the route, like the corner markers. Tapping one shows e.g. "Hit · 0.6 g · 38 mph".
- The tapped-moment panel shows e.g. "Road 4 of 5 · Rough · 43 mph".
- The summary details show rated distance per level and the hit count.
- Cached routes are fetched again once to pick up the new columns, as in 0.7.0.

## Checks before step 1 counts as done

1. The `imu_up` against yaw-axis agreement from 1c, moving it from ⚠ to ✅.
2. The new index repeats across drives at the same 100 m cell at least as well as the crude 0.52.
   If it doesn't, the change made it worse: stop and look.
3. **Anchor check with the user, before the app work:** a one-off map of every back-filled drive,
   coloured by the starting bands. The user names stretches they know, from smooth to awful, and
   the bands move until those stretches land where the user would put them. Record the bands and
   the date here.
4. Hits checked against places the user knows (a pothole, a rail crossing).
5. On the phone, on a real drive: chip, colours, markers, tap readout and summary. Add a CHANGELOG
   note, as for 0.7.0 and 0.8.0.

## Order of work and checkpoints

1. vehicle_state: the columns, the quaternion parse and tests, then image and deploy. New drives
   fill from then on.
2. rerun back-fill: report-only first, then `--apply`.
3. `road.py` and calibration (k, bands, hits, the map). **Checkpoint with the user:** the numbers
   and the anchor check.
4. drive_summary metrics 9 and the registry column: images, deploy and Argo refresh. Summaries
   recompute on their own.
5. CANStream 0.9.0: PR, CI release, install, phone check.

## Later steps (outline only; ask first)

- **Step 2, a road map across drives:** 50–100 m cells keyed by location and direction of travel.
  A cell's rating is the median of its passes, and the pass count is its confidence. Includes the
  per-car scale from stretches shared with the Impala, and an app map screen showing every road
  driven.
- **Step 3, optional:** snap cells to OpenStreetMap ways for summaries by named road, a live
  roughness readout on the Drive screen, and a comparison with a public road-condition dataset if
  one covers these roads.
