# Iggy 0.8.0's message cleaner deletes unexpired data after a restart (2026-11-28)

**Do not enable the cleaner on `apache/iggy:0.8.0`.**

## What happened

`IGGY_DATA_MAINTENANCE_MESSAGES_CLEANER_ENABLED=true` was deployed with every topic at a 14-day
expiry. On its first run, about a minute after the restart, it deleted every closed segment of two
topics, including a `telemetry.raw.can` segment last written the day before:

- `telemetry.raw.can`: 32 segments, 31,318,008 records. Only the active segment was left.
- `telemetry.discovery.can`: 9 segments, 9,102,939 records.

The cleaner was reverted before its next run; `decoded.can` (22 segments) and `raw.imu` (3) were untouched.

## Impact

- `raw.can`: no data lost. `archive_verify` had found all 31,996,429 retained records in the Parquet
  archive earlier the same day, and no drive was recorded in between.
- `discovery.can`: those records are not archived. They derive from raw CAN, and what
  can-discovery had stored in the registry database is unaffected. `backfill` now reaches less far.
- Checked 2026-11-29: every session of a vehicle without a DBC that recorded CAN has its discovery
  result stored. The one without a result (vehicle 6) recorded only GPS and IMU.
- The Parquet archive is now the only copy of the older raw CAN in the pipeline, and its bucket
  (`race-logger`) is in neither the local nor the offsite bucket backup list.

## Cause

Reproduced with a local `apache/iggy:0.8.0`, 1 MiB segments, 14-day expiry, data seconds old:

| | segments | messages |
|---|---|---|
| cleaner on, no restart, 30 s later | 6 | 6000 |
| same server restarted, 30 s later | 1 | 500 |

Why a restart does this was not traced in Iggy's source. ⚠ unverified: sealed segments may load
without their last-message timestamp and so look expired.

## What was missed

The earlier local test showed that enabling the cleaner removed data, and was not checked for
whether it *kept* data younger than the expiry. A retention test needs both.

## Options (none chosen)

- Leave the cleaner off. Disk is not pressing (2.1 TB free on the share).
- Check whether a newer Iggy fixes it, with the restart case above.
- Prune with an explicit job that deletes segments only after the archive is verified.
