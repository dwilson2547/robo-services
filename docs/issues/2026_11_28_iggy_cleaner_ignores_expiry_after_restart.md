# Iggy 0.8.0: after a restart the cleaner trims topics as if their size limit were zero (2026-11-28)

**Do not enable the cleaner on `apache/iggy:0.8.0` until every topic's max size reads `unlimited`.**
Corrected 2026-11-30. The first version of this note said the cleaner "deletes every closed segment,
whatever the expiry" and guessed that segments loaded without a timestamp. Both were wrong. (The file
name predates the correction.)

## What happened

`IGGY_DATA_MAINTENANCE_MESSAGES_CLEANER_ENABLED=true` was deployed with every topic at a 14-day
expiry. On its first run it deleted closed segments holding data younger than that, and was reverted
before its next run:

- `telemetry.raw.can`: 32 segments, 31,318,008 records.
- `telemetry.discovery.can`: 9 segments, 9,102,939 records.
- `decoded.can` and `raw.imu` were untouched (consumer offsets blocked them, below).

## Impact

- `raw.can`: no data lost. `archive_verify` had found all 31,996,429 retained records in the Parquet
  archive earlier the same day, and no drive was recorded in between.
- `discovery.can`: not archived. They derive from raw CAN, and what can-discovery had stored in the
  registry database is unaffected. `backfill` now reaches less far.
- Checked 2026-11-29: every session of a vehicle without a DBC that recorded CAN has its discovery
  result stored. The one without a result (vehicle 6) recorded only GPS and IMU.

## Cause

A topic created or updated without a max size stores `server_default` (wire value 0) in Iggy's state
log. The running server shows it resolved (`unlimited`); **after a restart it is replayed unresolved**.
In `core/server/src/shard/system/segments.rs` (`clean_topic_messages`), size-based trimming runs for
any max size other than `Unlimited`, and `ServerDefault.as_bytes_u64()` is 0. The topic is therefore
always "over its limit", and sealed segments are deleted oldest first. Expiry plays no part.
Read at the image's own commit (`f4222f09`, from its OCI revision label).

The rest of the design works as documented:

- Expiry is measured from a sealed segment's newest message. A zero timestamp is explicitly guarded
  (`Segment::is_expired`), so that known upstream bug is not what happened here.
- Neither expiry nor size trimming deletes a segment ending past the **lowest stored consumer or
  consumer-group offset** of the partition, and each skip logs `blocked from ... deletion by`.
  With no stored offsets there is no barrier.

## Reproduction (local `apache/iggy:0.8.0`, 1 MiB segments, cleaner on, restarted)

| topic | max size after restart | segments kept of 6 |
|---|---|---|
| created without a max size, 14-day expiry, data seconds old | `server_default` | 1 |
| created with `-m unlimited` | `unlimited` | 6 |
| created without, then `topic update -m unlimited` | `unlimited` | 6 |
| created without, consumer offset stored at 2500 | `server_default` | 4 (from offset 2200, warning logged) |

Repair test (90 s expiry): topic already reading `server_default`, updated to `unlimited` with the
cleaner off, old data written, 100 s wait, new data written, cleaner enabled. Only the two wholly old
segments were deleted; the segment holding both old and new data stayed. A second restart changed nothing.

## Production state (read 2026-11-30)

All 12 topics read `server_default`, so enabling now would trim them again, down to the barrier.

Stored offsets that block deletion even after the repair (nothing moves them):

| topic | offset file | value | what it is |
|---|---|---|---|
| `raw.gps`, `raw.imu`, `decoded.can`, `unknown.can` | `vehicle-state` group (no members) | 499, 499, 499, 5 | leftover: vehicle-state now polls by explicit offset |
| `raw.can`, `raw.imu`, `raw.gps` | consumer `0` (last written 11-27) | 31365967, 2450213, 197180 | ⚠ unverified: leftover from the old archive writer |

## Before enabling

1. With the cleaner off, `iggy topic update -m unlimited <stream> <topic> <name> none 14days` for all
   12 topics (repeat the expiry: leaving it out resets it).
2. Any topic created or updated later must also pass `-m unlimited`. The services call `create_topic`
   without a max size, so a new topic is exposed after the next restart.
3. Remove the leftover offsets, or those topics keep everything from that point on.
4. Check that archived data covers what will expire, then enable and read the cleaner's log.

⚠ unverified: upstream's 0.9.0 `segment_cleaner.rs` resolves `ServerDefault` to the configured
default, which looks like a fix; not run or tested here.

## What was missed

The local test before enabling showed that data was removed, and never checked that data younger than
the expiry survived, or restarted the server with the cleaner on. A retention test needs both.
