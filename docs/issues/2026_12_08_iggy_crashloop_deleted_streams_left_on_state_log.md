# Iggy 0.8.0 on NFS: a failed stream delete is dropped from the state log, and the next restart crash-loops (2026-12-08)

**Do not delete streams or topics on this Iggy (`pub-sub/iggy`, `apache/iggy:0.8.0`, data on the `nfs-dataset`
volume) until this is solved.** A delete that fails halfway removes the stream from memory but never writes it to
the state log. The next restart then replays the stream, finds directories missing, and stops.

## What happened

1. 2026-11-28 20:47: the decode benchmark created streams `bench-decode-old` (id 1), `bench-decode-old2` and
   `bench-decode-new` (id 2) on the cluster Iggy. Each had 3 topics with 1 partition.
2. 20:48:12: this is the last write to `/local_data/state/log`. At 20:57 stream 1's `topics/` directory changed
   (most likely when its `topics/0` was removed), and the state log did not change.
3. Iggy kept running from 2026-11-28 20:17 until 2026-12-08 06:55. At 06:55 the k8s-main microk8s restart killed
   it (cluster-config `docs/issues/2026_12_08_core22_refresh_restarted_microk8s_on_k8s_main.md`).
4. Every start after that, for about 7.5 hours and 91 restarts, failed the same way:
   ```
   ERROR shard-0 server::shard: Failed to load segments for stream: 1, topic: 0, partition: 0: Cannot read partitions directories.
   ERROR main iggy_server: Shard 1 panicked: metadata not initialized - writer must publish before reads
   ```
   The state log still lists stream 1, topic 0, but `streams/1/topics/0/` was gone.
5. While Iggy was down, nothing could publish to it, all four Flink jobs kept restarting, and `ArchiveWriterSilent`
   fired.

## Cause (read at the image's commit `f4222f09`)

- **Startup:** `core/server/src/bootstrap.rs` `collect_log_files` lists every partition directory the metadata
  names. If a directory is missing, it fails with `CannotReadPartitions`, and that is fatal. An empty directory is
  fine: the shard creates an initial segment in it.
- **Delete:** `core/server/src/shard/execution.rs` `execute_delete_stream` does these steps in order:
  1. removes the stream from the in-memory metadata;
  2. `shard.delete_stream(stream).await?` deletes the files;
  3. `state.apply(DeleteStream)`, which writes the state log.

  If step 2 fails, step 3 never runs. The stream is then gone from memory but still in the state log.
- **Why step 2 fails here:** seen on 2026-12-08 at 14:27:33, when both bench streams were deleted with the CLI.
  - Stream 1, topic 0 belongs to shard 0, which ran the delete. Its files were deleted cleanly.
  - The next partitions belong to shard 1. Their directories kept `.nfs…` files, the files NFS leaves when a file
    that is still open gets deleted. Removing the directory then failed with "Failed to delete partition
    directory".
  - The error text names stream 0, topic 0, partition 0, but that's wrong: stream 0 was untouched, and the info
    lines just before it name stream 1.
  - ⚠ unverified: the rule "only partitions on other shards fail" comes from this single delete. It has not been
    tested on a local disk or with a single shard.

## Repair (2026-12-08)

1. Checked first that the message cleaner is off. The running config shows `cleaner_enabled: false`, so a restart
   could not trim telemetry (see `2026_11_28_iggy_cleaner_ignores_expiry_after_restart.md`).
2. Created the missing empty `streams/1/topics/0/partitions/0/`, owned `nobody:root`, mode 777 like its neighbours,
   with a one-off Job. Restarted Iggy, and it started.
3. Deleted both bench streams with the CLI (the user confirmed they were throwaway). Both deletes hit the failure
   above, and the state log stayed at 7,720 bytes from 2026-11-28 20:48. The delete had removed the directory from
   step 2 again.
4. Recreated that directory and restarted Iggy once more to prove it survives a restart. It came back with
   streams 0, 1 and 2.
5. Stream 0 `can-pub-sub-probe` was intact throughout:
   - 12 topics, 89,124,498 messages;
   - 101 segment files adding up to 99.29 GB on disk, which matches Iggy's own count.
6. Afterwards:
   - All four FlinkDeployments went back to RUNNING by 14:33 UTC.
   - Consumer groups `archive-writer`, `can-decode` and `session-tracker` have their members back.
   - Today's alerts (TargetDown iggy, KubePodCrashLooping, ArchiveWriterSilent) cleared.

## Left as is

- `bench-decode-old` and `bench-decode-new` are still there, with 0 messages. Deleting them again would set the
  same trap.
- To remove them for good, the delete has to succeed in one go. Untested ideas:
  - run Iggy with a single shard for the delete, so shard 0 owns every partition;
  - upgrade past 0.8.0 (details below);
  - stop Iggy and fix the state log offline. It's a binary format, so this is a last resort.
- Partitions `streams/1/topics/1/partitions/0` and `streams/2/topics/0/partitions/0` lost their segment files in the
  failed delete. Iggy recreated them empty at startup, and these streams held no messages.

### Newer releases (read from source, 2026-12-08)

- **The order is reversed in 0.9.0 and 0.10.0.** A delete is committed to the metadata log first. Each partition's
  owning shard then removes the directory in the background (`tear_down_owned_partition` in
  `core/server/src/partition_reconciler.rs`), and a failed removal is retried with backoff. A half-finished delete
  can no longer leave the stream in the log with its files gone, which is what crash-looped 0.8.0.
  0.10.0 also waits for the partition's in-flight writes to finish before removing anything.
  Read at tags `server-0.9.0` (71f29618) and `server-0.10.0` (91e02063).
- Neither release handles `.nfs` files, and the partition's open files are only dropped after the removal succeeds.

### 0.9.0 on NFS, tested 2026-12-08

Setup: `apache/iggy:0.9.0` in a Job on k8s-worker1, 4 shards, a fresh `nfs-dataset` ephemeral volume
(manifests not kept; the Jobs self-deleted with their volumes). Results:

- **Delete:** the stream and topic deletes return OK and are gone from `stream list` at once. Removing the files
  fails with `Resource busy (os error 16)` on the `.nfs*` files (2 per partition) and retries every ≤60 s. After
  10 tries (about 5 min) it logs "partition reconciliation keeps failing ... operator intervention needed".
- **Restart:** clean. The deleted stream and topic stay gone. The kept stream comes back with its messages. Only
  empty partition directories are left, and they are never cleaned up. 0.8.0's crash-loop does not happen.
- **Recreate before a restart:** breaks. A new stream gets the deleted one's ID (0); stream and topic create
  succeed, but every send hangs about 30 s and fails until Iggy restarts.
- **Recreate after a restart:** works on top of the leftover empty directories and survives another restart.
- Rule on 0.9.0 over NFS: after deleting a stream or topic, restart Iggy before creating new ones.
- **Same test on the node's local SSD** (`emptyDir` on k8s-worker1): all 12 partition directories removed within
  10 s, no errors, a stream recreated in the same run took writes, and the restart was clean. The problems above
  are NFS-only.
- Not tested: 0.10.0, consumer groups.

### Local SSD instead of NFS (measured 2026-12-08)

- Each node has one SATA SSD (daniel-ainode1: NVMe) as its root disk, about 500 GB. Free: k8s-main 378 GB,
  k8s-worker1 397 GB, k8s-worker2 370 GB (node-exporter). Local storage shares that disk with the OS and containerd.
- Stream 0 growth, from segment file mtimes: about 81 GB written in November and 18.5 GB over 2026-12-01..08,
  so roughly 2.3-2.7 GB a day. With nothing deleted, that fills a worker's free space in about 4-5 months, so
  local storage needs retention.
- Local storage pins Iggy to one node, and a lost disk loses Iggy's copy. Since 2026-12-09 the archive writer
  archives every topic of the stream (it was the four raw topics before). Verified 2026-12-09 04:48Z with
  `archive_verify --topics '*'` (one-off Job on k8s-main, 78 min, peak 5.3 GB): all 89,124,498 records Iggy
  retained, 12 topics, are in the archive. The `race-logger` bucket itself is not backed up yet (TODO "Back up the
  telemetry archive").

Upgrade gotchas found on the way:

- 0.9.0 refuses to boot on any unknown `IGGY_*` env var, including the ones Kubernetes injects for the `iggy`
  Service (`IGGY_SERVICE_HOST`, `IGGY_PORT_8090_TCP`, ...). Set `enableServiceLinks: false` on the pod.
- `IGGY_SHARDING_CPU_ALLOCATION` and `IGGY_SHARDING_PIN_CORES` are accepted names.
- The message cleaner is on by default in 0.9.0 (`[data_maintenance.messages] cleaner_enabled = true`). It removes
  old segments of topics with a finite `message_expiry` or `max_topic_size`; 0.8.0 had it off.
- Without `encoding_secret`/`decoding_secret` the server generates a JWT secret at boot, so HTTP tokens stop
  working after every restart.
- The built-in defaults bind TCP, HTTP, QUIC and WebSocket to 127.0.0.1.
- More found 2026-12-09, all tested on a local 0.9.0: `IGGY_PATH` replaces `IGGY_SYSTEM_PATH`, CORS origins
  are one bracketed list, a `0.0.0.0` bind needs `IGGY_NODE_ADVERTISED_ADDRESS`, `/metrics` needs a token,
  and topics get no retention unless it is set at creation. Details and the cutover plan:
  `docs/plans/2026-12-09-iggy-0.9.0-migration.md`.
- Per the release posts, neither release can read 0.8.x data, and 0.10.0 can't read 0.9.x data: "until 1.0.0, an
  upgrade means starting from a fresh data directory". Clients and the server must be upgraded together (0.10.0
  refuses 0.9.x clients at login). Stream 0's history would not carry over (since 2026-12-09 the Parquet
  archive holds all of it).
- The 0.10.0 source agrees, and promises less (read 2026-12-09 at `server-0.10.0`): the metadata snapshot reader
  accepts formats 14–15 only (0.9.0 writes 5), and the oldest client protocol accepted at login equals the
  current one (0.12.2), with the comment "Keep this equal to the current protocol unless compatibility with older
  released protocols has been verified. Decide the range per stable release." So even a 0.10.x patch may refuse
  0.10.0 clients; treat every pre-1.0 upgrade as fresh data plus all clients at once.
- 0.10.0 also changes the Python SDK (release post): `poll_messages` takes `PollOptions`, consumer groups commit
  nothing by default, Python 3.11+ (our images are 3.12/3.13). Our Python clients (`archive_writer`,
  `archive_verify`, `can_decode`, `session_tracker`, `vehicle_state`) would need code changes, not just a pin.

## What to check after any Iggy restart

`kubectl logs -n pub-sub deploy/iggy | grep "Cannot read partitions"`. If it names a partition, the fastest
safe fix is to create that empty directory. Don't delete the stream: that's what caused this.
