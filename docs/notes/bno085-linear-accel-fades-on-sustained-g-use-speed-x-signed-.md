---
title: BNO085 linear accel fades on sustained g; use speed x signed yaw for lateral
date: 2026-12-11
tags: imu,bno085,g-force,drive-summary,canstream
source: robotics/robo-services/docs/plans/2026-11-03-trip-pipelines.md
---

Checked 2026-12-11 on two Impala drives (sessions 1797009005959, 1796837396340; vehicle_state 1 s rows).

- The dongle BNO085's linear acceleration fades during sustained g: braking runs of 3 s or more read about 0.30 of the CAN-speed deceleration. The first second reads 60-90 %, it falls to about 0 within 2-3 s, and sometimes turns positive. Rotating the mount out does not fix it: the best linear fit of accel_mean onto [CAN lon g, lateral g] gives gains of 0.14-0.22 on longitudinal and 0.31-0.53 on lateral. Use it for transients (bumps), not for g readouts. The likely cause (unverified) is the fusion pulling its gravity estimate toward sustained acceleration.
- Lateral g = speed x signed yaw rate matches GPS (speed x heading rate): correlation 0.99 and 0.96, slope 1.00. The yaw axis is the principal axis (PCA) of the drive's gyro_mean vectors. Its sign is arbitrary per drive (it flipped between these two), so set it by correlating with the GPS heading rate. Alignment is best at lag 0.
- The drive summary's speed x |gyro| reads only +0.01-0.02 g on straights (pitch and roll are 1-4 % of gyro energy). Peaks and event counts match the signed method; what it lacks is left vs right.
- Longitudinal g from CAN speed reads about 5 % above the GPS-speed derivative (slope 0.945-0.949), matching the speedometer over-read found on drive 1.
- On this car the dongle's z axis is within about 6 deg of vertical.
- The GPS heading's timing depends on the receiver. The phone's own location reports a turn 1-3 s after the gyro sees it: correlation 0.5-0.73 at the best lag on the 2026-11 drives, and under 0.5 at lag 0. The dongle's MAX-M10S matches at lag 0 (0.97-1.0). Any check of the gyro against the heading has to try lags. Metrics version 4 didn't, and dropped lateral on 9 of 48 drives until version 5 (2026-12-11, gforce.py HEADING_LAGS_S).
