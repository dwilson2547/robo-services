---
title: Calibrate summary thresholds on live drives with a read-only vehicle_state dump
date: 2026-12-12
tags: drive-summary,calibration,timescaledb
---

Threshold constants in drive_summary metrics (corner g, event g) can be calibrated on real data without touching the cluster: read-only psql via kubectl exec into timescaledb-0 (secret timescaledb-credentials), row_to_json the sessions, then run the repo's own gforce/summarise modules over the dump offline. Used 2026-12-12 to pick corner detection at 0.15 g with 2 s / 5 deg guards: 364 corners over 48 drives, median 5 per drive; corner direction agreed the GPS heading on 357 of 362 corners, validating the yaw sign fit end to end.
