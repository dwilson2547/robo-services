from __future__ import annotations

import asyncio
import base64
import io
import json
from datetime import UTC, datetime

import pyarrow.parquet as pq
import pytest

from can_pub_sub_probe import archive_writer as w
from can_pub_sub_probe.archive_writer import (
    build_buffer_key,
    build_object_key,
    normalize_record,
)
from can_pub_sub_probe.iggy_backend import IggyMessage, _encode_message


def test_build_object_key_partitions_topic_and_session() -> None:
    key = build_object_key(
        prefix="raw-telemetry",
        topic="telemetry.raw.gps",
        source_session="session/one",
        event_date="2026-06-20",
        event_hour="09",
    )
    assert key.startswith(
        "raw-telemetry/topic=telemetry.raw.gps/source_session=session_one/date=2026-06-20/hour=09/part-"
    )
    assert key.endswith(".parquet")


def test_normalize_record_extracts_partition_fields() -> None:
    archived_at = datetime(2026, 6, 20, 9, 30, tzinfo=UTC)
    message = IggyMessage(
        _payload=(
            b'{"device_id":"DEVICE-1","source_session":"session-1","captured_at":"2026-06-20T09:17:01Z",'
            b'"message_type":"telemetry","source":"gps","latitude":37.0,"longitude":-112.0}'
        ),
        headers={"x-test": "1"},
    )

    record = normalize_record(topic="telemetry.raw.gps", message=message, archived_at=archived_at)
    key = build_buffer_key(record)

    assert key.topic == "telemetry.raw.gps"
    assert key.source_session == "session-1"
    assert key.date == "2026-06-20"
    assert key.hour == "09"
    assert record["device_id"] == "DEVICE-1"
    assert record["headers_json"] == '{"x-test":"1"}'


# --- every topic, zstd, big files (2026-12-08) ---


def settings(**overrides) -> w.ArchiveWriterSettings:
    values = dict(iggy_connection_string="x", iggy_stream="s", topics=("t",), s3_endpoint="x", s3_bucket="b",
                  s3_access_key="x", s3_secret_key="x", key_prefix="p", max_records_per_file=20_000,
                  max_seconds_per_file=3600.0, idle_sleep_seconds=0.0, group="g")
    values.update(overrides)
    return w.ArchiveWriterSettings(**values)


class Message:
    def __init__(self, offset: int, session: str) -> None:
        self._offset = offset
        body = {"source_session": session, "captured_at": "2026-12-01T10:00:00Z", "n": offset}
        self._payload = _encode_message(json.dumps(body).encode(), {})

    def offset(self) -> int:
        return self._offset

    def payload(self) -> bytes:
        return self._payload


class FakeIggy:
    """Messages and stored offsets; archiver_for gives it a poll that reads from the archiver's next offset."""

    def __init__(self, messages) -> None:
        self.messages, self.counts, self.stored = messages, [], []

    async def store_offset(self, offset, partition):
        self.stored.append(offset)


class FakeBucket:
    def __init__(self) -> None:
        self.bodies: list[bytes] = []

    def put_object(self, Bucket, Key, Body, **_):
        self.bodies.append(Body)


def archiver_for(messages, **overrides):
    iggy, bucket = FakeIggy(messages), FakeBucket()
    archiver = w.TopicArchiver(settings(**overrides), bucket, iggy, "t")
    archiver.group, archiver.next, archiver.stored = iggy, 0, -1
    # the SDK's PollingStrategy.Offset is opaque here: track the requested offset ourselves
    async def poll(stream, topic, partition, strategy, count, auto_commit):
        iggy.counts.append(count)
        return [m for m in iggy.messages if m.offset() >= archiver.next][:count]
    iggy.poll_messages = poll
    return archiver, iggy, bucket


def archived_offsets(bucket: FakeBucket) -> list[int]:
    return sorted(o for body in bucket.bodies for o in pq.read_table(io.BytesIO(body)).column("iggy_offset").to_pylist())


def test_full_topic_uploads_partial_buffers_instead_of_stopping(monkeypatch) -> None:
    # Five sessions interleaved: no buffer reaches a full file, none is old enough. Before
    # 2026-12-08 the topic stopped reading at the cap and waited for buffers to age out.
    monkeypatch.setattr(w, "MIN_UNFLUSHED", 0)
    monkeypatch.setattr(w, "POLL_BATCH", 4)
    messages = [Message(i, f"s{i % 5}") for i in range(40)]
    archiver, iggy, bucket = archiver_for(messages, max_records_per_file=10)  # cap 20
    for _ in range(30):
        asyncio.run(archiver.step())
    assert archiver.next == 40, "reading stopped"
    uploaded = archived_offsets(bucket)
    assert len(uploaded) + archiver.unflushed == 40 and len(set(uploaded)) == len(uploaded)
    still_buffered = [s.records[0]["iggy_offset"] for s in archiver.buffers.values() if s.records]
    assert archiver.stored == (min(still_buffered) if still_buffered else 40) - 1


def test_records_stay_buffered_until_a_file_is_full_or_old(monkeypatch) -> None:
    monkeypatch.setattr(w, "POLL_BATCH", 100)
    archiver, _, bucket = archiver_for([Message(i, "s") for i in range(250)])
    asyncio.run(archiver.step())
    asyncio.run(archiver.step())
    asyncio.run(archiver.step())
    assert bucket.bodies == [] and archiver.unflushed == 250 and archiver.stored == -1


def test_polls_ask_for_poll_batch_not_a_whole_file() -> None:
    archiver, iggy, _ = archiver_for([Message(i, "s") for i in range(3)])
    asyncio.run(archiver.step())
    assert iggy.counts == [w.POLL_BATCH]


def test_files_are_zstd() -> None:
    bucket = FakeBucket()
    state = w.BufferState(started_at=datetime(2026, 12, 8, tzinfo=UTC))
    state.records.append({"topic": "t", "iggy_offset": 1, "payload_json": "{}"})
    w.flush_buffer(settings(), bucket, w.BufferKey("t", "s", "2026-12-08", "10"), state)
    meta = pq.ParquetFile(io.BytesIO(bucket.bodies[0])).metadata
    assert {meta.row_group(0).column(i).compression for i in range(meta.num_columns)} == {"ZSTD"}


class Topics:
    def __init__(self, count, by_id) -> None:
        self.count, self.by_id, self.asked = count, by_id, []

    async def get_stream(self, stream):
        return type("Stream", (), {"topics_count": self.count})() if self.count is not None else None

    async def get_topic(self, stream, topic_id):
        self.asked.append(topic_id)
        name = self.by_id.get(topic_id)
        return type("Topic", (), {"name": name})() if name else None


def test_list_topics_skips_ids_of_deleted_topics() -> None:
    client = Topics(3, {0: "a", 1: "b", 3: "d", 4: "never-asked"})
    assert asyncio.run(w.list_topics(client, "s")) == ("a", "b", "d")
    assert client.asked == [0, 1, 2, 3]


def test_list_topics_refuses_a_partial_list(monkeypatch) -> None:
    # never archive only some topics quietly; a real 0.8.0 answers a deleted id with None (checked 2026-12-08)
    monkeypatch.setattr(w, "MAX_TOPIC_ID_GAP", 5)
    client = Topics(3, {0: "a", 1: "b", 9: "far"})
    with pytest.raises(RuntimeError, match="found 2 of 3"):
        asyncio.run(w.list_topics(client, "s"))
    assert client.asked == [0, 1, 2, 3, 4, 5, 6]


def test_star_anywhere_means_every_topic() -> None:
    client = Topics(2, {0: "a", 1: "b"})
    assert asyncio.run(w.resolve_topics(settings(topics=("x", w.ALL_TOPICS)), client)) == ("a", "b")
    assert asyncio.run(w.resolve_topics(settings(topics=("x", "y")), Topics(None, {}))) == ("x", "y")
    with pytest.raises(w.NoTopics):
        asyncio.run(w.resolve_topics(settings(topics=(w.ALL_TOPICS,)), Topics(None, {})))


def test_writer_waits_for_a_stream_that_has_no_topics_yet(monkeypatch) -> None:
    # a new cluster: the writer may start before anything creates the stream; it must not crash-loop
    monkeypatch.setattr(w, "TOPIC_WAIT_S", 0.05)
    client = Topics(None, {})

    async def connect():
        return None
    client.connect = connect

    async def go():
        stop = asyncio.Event()
        asyncio.get_running_loop().call_later(0.3, stop.set)
        await w.run(settings(topics=(w.ALL_TOPICS,)), FakeBucket(), stop, client_factory=lambda: client)
    asyncio.run(go())  # returns once stopped, having asked again and again


def test_crowded_topic_uploads_the_largest_buffers_down_to_half(monkeypatch) -> None:
    monkeypatch.setattr(w, "MIN_UNFLUSHED", 0)
    monkeypatch.setattr(w, "POLL_BATCH", 20)
    # cap 20 with 10-record files: 9 + 6 + 3 + 2 records in four sessions, none full or old
    sessions = ["a"] * 9 + ["b"] * 6 + ["c"] * 3 + ["d"] * 2
    archiver, _, bucket = archiver_for([Message(i, s) for i, s in enumerate(sessions)], max_records_per_file=10)
    asyncio.run(archiver.step())
    sizes = sorted(pq.read_table(io.BytesIO(b)).num_rows for b in bucket.bodies)
    assert sizes == [6, 9] and archiver.unflushed == 5  # a and b went; c and d wait for more


def test_binary_payloads_are_kept_exactly() -> None:
    raw = bytes(range(256))
    record = normalize_record(topic="telemetry.frames", message=IggyMessage(raw, {}, 7),
                              archived_at=datetime(2026, 12, 8, tzinfo=UTC))
    assert record["payload_json"] is None and base64.b64decode(record["payload_base64"]) == raw
    assert record["source_session"] == "unknown-session" and record["event_date"] == "2026-12-08"
    text = normalize_record(topic="t", message=IggyMessage(b'{"a":1}', {}, 8), archived_at=datetime.now(UTC))
    assert text["payload_json"] == '{"a":1}' and text["payload_base64"] is None


def test_defaults_archive_every_topic_in_big_files(monkeypatch) -> None:
    for name in ("ARCHIVE_WRITER_TOPICS", "ARCHIVE_WRITER_MAX_RECORDS_PER_FILE", "ARCHIVE_WRITER_MAX_SECONDS_PER_FILE"):
        monkeypatch.delenv(name, raising=False)
    for name in ("IGGY_CONNECTION_STRING", "ARCHIVE_WRITER_S3_ACCESS_KEY", "ARCHIVE_WRITER_S3_SECRET_KEY"):
        monkeypatch.setenv(name, "x")
    s = w.ArchiveWriterSettings.from_env()
    assert (s.topics, s.max_records_per_file, s.max_seconds_per_file) == (("*",), 20_000, 300.0)
