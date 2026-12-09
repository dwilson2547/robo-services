---
title: Parquet archive vs Iggy size per record, and what better encoding buys (measured 2026-12-08)
date: 2026-12-08
tags: iggy,parquet,archive,retention,storage
---

Measured 2026-12-08 with a read-only Job over the race-logger bucket (prefix raw-telemetry/) and prod Iggy topic stats.

- Iggy stores about 1.1 KB per CAN frame (telemetry.raw.can 35.06 GB / 32.0M messages; decoded.can and unknown.can the same per message). Each frame is a JSON envelope (~1.3 KB) around 8 data bytes, with the bytes twice (data and data_hex).
- The archive writer's Parquet (Snappy, one file per <=250 records or 30 s) stores 104 B per CAN frame, 140 B per IMU row, 239 B per GPS row: about 10x smaller than Iggy.
- Re-encoding the same 15k CAN rows: one file with Snappy 78 B/row, zstd-3 31 B/row, zstd-9 23 B/row, payload JSON parsed into columns + zstd-3 9 B/row (that last one left out the writer's own columns such as archived_at and iggy_offset, so it is a little optimistic).
- Bucket on 2026-12-08: 8.5 GB in about 259k objects (raw.can 7.86 GB, 241k objects averaging 33 KB). Listing it takes ~4 min. Per event day, raw.can ranged from 14 MB to 2.9 GB (drive days are the big ones).
- On 2026-12-08 only the four telemetry.raw.* topics were archived. Since 2026-12-09 00:56Z (image 20261208-all-topics-zstd) the writer archives every topic (`*`) in zstd files of up to 20k records, and backfilled the other 8 topics from the oldest message Iggy held.
- Every Iggy topic already has message_expiry 14days; it is not enforced because the 0.8.0 cleaner is off (see the Iggy retention TODO).
