# robo-services Helm chart

This chart packages the robo-services-side workloads that still live in the
`robo-services` namespace: the registry service plus the Flink derivation jobs.
The pub/sub ingress components (`kreceiver`, Mosquitto, and Iggy) are treated as
external dependencies in the `pub-sub` namespace.

## Default shape

- Namespace: `robo-services`
- Secret: `kreceiver-secret`
- External broker target: `iggy.pub-sub.svc.cluster.local:8090`
- External MQTT broker target: `mosquitto.pub-sub.svc.cluster.local:1883`
- Optional pipeline workers: `speed-derivation`, `lap-segmentation`, `track-position`, `track-position-timescale-sink`, and `parquet-archive-writer`
Registry analytics API: `/api/analytics/*` backed by Timescale when `TIMESCALE_DATABASE_URL` is configured

## Example

```bash
helm template robo-services ./helm/robo-services
helm upgrade --install robo-services ./helm/robo-services \
  --set secret.iggyConnectionString='iggy+tcp://iggy:replace-me@iggy.pub-sub.svc.cluster.local:8090'
```

To render the speed derivation too:

```bash
helm template robo-services ./helm/robo-services \
  --set secret.iggyConnectionString='iggy+tcp://iggy:replace-me@iggy.pub-sub.svc.cluster.local:8090' \
  --set speedJob.enabled=true

To render the Timescale sink POC as well, create a `timescaledb-credentials` Secret in the
`robo-services` namespace with `POSTGRES_USER` and `POSTGRES_PASSWORD`, then enable:

```bash
helm template demo ./helm/robo-services \
  --set trackPositionTimescaleSinkJob.enabled=true
```

The registry deployment also uses that same `timescaledb-credentials` Secret to power the
analytics API endpoints:

```text
GET  /api/analytics/sessions
GET  /api/analytics/sessions/{source_session}/laps
POST /api/analytics/delta-time
POST /api/analytics/segment-stats
```

For the raw immutable archive path, create a `race-logger-bucket-credentials` Secret in the
`robo-services` namespace with `S3_ACCESS_KEY` and `S3_SECRET_KEY`, then enable:

```bash
helm template demo ./helm/robo-services \
  --set archiveWriter.enabled=true
```

`archiveWriter.topics.names: ["*"]` archives every topic the stream has when the writer starts; a
topic created later is picked up at its next restart. A topic the writer's consumer group has no position
for starts at the oldest message Iggy still has, so adding a topic backfills it. To start at the live tip
instead, run the writer once with `--seed latest` and `ARCHIVE_WRITER_TOPICS` set to just the new topics
(with `*` it would also move every other topic to its tip and skip whatever was not archived yet). Files are zstd Parquet
of up to `batching.maxRecordsPerFile` records or `batching.maxSecondsPerFile` seconds per session and hour.

To temporarily render the legacy in-chart Mosquitto for local-only testing:

```bash
helm template robo-services ./helm/robo-services \
  --set mosquitto.enabled=true
```

kreceiver is not in this chart: it is deployed from `infra/cluster-config/pub-sub/`, and its source
is `ingest/kreceiver/` in this repo.
