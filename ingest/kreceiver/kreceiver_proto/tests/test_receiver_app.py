from __future__ import annotations

import json
import sys
from pathlib import Path

import msgpack

ROOT = Path(__file__).resolve().parents[2]
SRC = Path(__file__).resolve().parents[4] / "src"
for _p in (ROOT, SRC):
    if str(_p) not in sys.path:
        sys.path.insert(0, str(_p))

# Load can_pub_sub_probe.pubsub directly to skip __init__.py (which requires apache_iggy).
import importlib.util as _ilu
import types as _types

if "can_pub_sub_probe" not in sys.modules:
    _pkg_stub = _types.ModuleType("can_pub_sub_probe")
    _pkg_stub.__path__ = [str(SRC / "can_pub_sub_probe")]
    _pkg_stub.__package__ = "can_pub_sub_probe"
    sys.modules["can_pub_sub_probe"] = _pkg_stub

_pubsub_spec = _ilu.spec_from_file_location(
    "can_pub_sub_probe.pubsub",
    SRC / "can_pub_sub_probe/pubsub.py",
)
_pubsub_mod = _ilu.module_from_spec(_pubsub_spec)  # type: ignore[arg-type]
sys.modules["can_pub_sub_probe.pubsub"] = _pubsub_mod
_pubsub_spec.loader.exec_module(_pubsub_mod)  # type: ignore[union-attr]
InMemoryPubSubBackend = _pubsub_mod.InMemoryPubSubBackend
from kreceiver_proto.config import ReceiverSettings
from kreceiver_proto.receiver_app import (
    PacketError,
    normalize_packet,
    normalize_packets,
    publish_diagnostic,
    publish_normalized,
    publish_packets,
)
from kreceiver_proto.telemetry_pb2 import TelemetryFrame


def test_normalize_packet_routes_gps_payload_to_gps_topic() -> None:
    settings = ReceiverSettings()
    payload = json.dumps(
        {
            "source": "gps-test-feed",
            "source_session": "esp32-gps-bench",
            "device_id": "gps-01",
            "captured_at": "2026-05-25T22:57:46Z",
        }
    ).encode("utf-8")

    normalized = normalize_packet(
        payload,
        ("192.168.0.113", 40000),
        settings,
        received_at="2026-05-25T22:57:47+00:00",
    )

    assert normalized.source_type == "gps"
    assert normalized.topic == "telemetry.raw.gps"
    assert normalized.session_id == "esp32-gps-bench:gps-01"


def test_normalize_packet_routes_rtk_payload_to_rtk_topic() -> None:
    settings = ReceiverSettings()
    payload = json.dumps(
        {
            "source": "rtk-base-roof",
            "source_session": "roof-survey-day-001",
            "device_id": "rtk-base-01",
        }
    ).encode("utf-8")

    normalized = normalize_packet(payload, ("192.168.0.50", 40000), settings)

    assert normalized.source_type == "rtk"
    assert normalized.topic == "telemetry.raw.rtk"


def test_normalize_packet_routes_imu_payload_to_imu_topic() -> None:
    settings = ReceiverSettings()
    payload = json.dumps(
        {
            "source": "imu-test-feed",
            "source_session": "esp32-gps-bench",
            "device_id": "imu-01",
            "message_type": "imu",
        }
    ).encode("utf-8")

    normalized = normalize_packet(payload, ("192.168.0.60", 40000), settings)

    assert normalized.source_type == "imu"
    assert normalized.topic == "telemetry.raw.imu"


def test_normalize_packet_rejects_missing_device_id() -> None:
    settings = ReceiverSettings()
    payload = json.dumps(
        {
            "source": "gps-test-feed",
            "source_session": "esp32-gps-bench",
        }
    ).encode("utf-8")

    try:
        normalize_packet(payload, ("192.168.0.113", 40000), settings)
    except PacketError as exc:
        assert str(exc) == "device_id must be a non-empty string"
    else:
        raise AssertionError("PacketError not raised")


def test_publish_normalized_uses_backend_abstraction() -> None:
    backend = InMemoryPubSubBackend()
    settings = ReceiverSettings()
    payload = json.dumps(
        {
            "source": "can-trip-feed",
            "source_session": "trip-001",
            "device_id": "can-01",
            "message_type": "frame",
        }
    ).encode("utf-8")
    normalized = normalize_packet(payload, ("10.0.0.5", 12345), settings)

    publish_normalized(backend, normalized)

    message = next(backend.subscribe("telemetry.raw.can"))
    decoded = json.loads(message.payload.decode("utf-8"))
    assert decoded["device_id"] == "can-01"
    assert message.headers["x-source-type"] == "can"
    assert message.headers["x-message-type"] == "frame"


def test_publish_packets_batches_per_topic_and_sends_the_last_one_after() -> None:
    from dataclasses import replace as dc_replace

    base = normalize_packet(
        json.dumps({"source": "can-trip-feed", "source_session": "s", "device_id": "d", "message_type": "frame"}).encode(),
        ("h", 1), ReceiverSettings())
    packets = [dc_replace(base, topic=topic, message_type=str(i))
               for i, topic in enumerate(["can", "imu", "can", "session", "can", "session"])]
    calls: list[tuple[str, list[str]]] = []

    class Recorder:
        def publish(self, topic, payload, headers):
            self.publish_many(topic, [(payload, headers)])

        def publish_many(self, topic, messages):
            calls.append((topic, [headers["x-message-type"] for _, headers in messages]))

    publish_packets(Recorder(), packets)

    assert calls == [("can", ["0", "2", "4"]), ("imu", ["1"]), ("session", ["3"]), ("session", ["5"])]


def test_publish_diagnostic_routes_to_diagnostics_topic() -> None:
    backend = InMemoryPubSubBackend()
    settings = ReceiverSettings()

    publish_diagnostic(
        backend,
        settings,
        reason="INVALID_PAYLOAD",
        detail="payload is not valid JSON",
        sender=("10.0.0.5", 12345),
        raw_payload=b"not-json",
    )

    message = next(backend.subscribe("telemetry.diagnostics.ingest"))
    decoded = json.loads(message.payload.decode("utf-8"))
    assert decoded["reason"] == "INVALID_PAYLOAD"
    assert decoded["detail"] == "payload is not valid JSON"


# --- MessagePack (race logger) tests ---


def _make_msgpack(tp: str = "gps", **extra: object) -> bytes:
    packet = {"did": "mid-tier-01", "sid": "s001", "tp": tp, **extra}
    return msgpack.packb(packet, use_bin_type=True)


def test_normalize_packet_msgpack_gps_routes_to_gps_topic() -> None:
    settings = ReceiverSettings()
    payload = _make_msgpack("gps", lat=35.1, lon=-80.9, fix=3)

    normalized = normalize_packet(
        payload,
        ("192.168.0.200", 1883),
        settings,
        received_at="2026-06-11T01:00:00+00:00",
    )

    assert normalized.source_type == "gps"
    assert normalized.topic == "telemetry.raw.gps"
    assert normalized.device_id == "mid-tier-01"
    assert normalized.source_session == "s001"
    assert normalized.session_id == "s001:mid-tier-01"
    assert normalized.captured_at is None


def test_normalize_packet_msgpack_imu_routes_to_imu_topic() -> None:
    settings = ReceiverSettings()
    payload = _make_msgpack("imu", ax=0.01, ay=-0.02, az=9.81)

    normalized = normalize_packet(payload, ("192.168.0.200", 1883), settings)

    assert normalized.source_type == "imu"
    assert normalized.topic == "telemetry.raw.imu"


def test_normalize_packet_msgpack_can_routes_to_can_topic() -> None:
    settings = ReceiverSettings()
    payload = _make_msgpack("can", id=0x7DF, data=[2, 1, 0, 0, 0, 0, 0, 0])

    normalized = normalize_packet(payload, ("192.168.0.200", 1883), settings)

    assert normalized.source_type == "can"
    assert normalized.topic == "telemetry.raw.can"


def test_normalize_packet_msgpack_rejects_missing_did() -> None:
    settings = ReceiverSettings()
    payload = msgpack.packb({"sid": "s001", "tp": "gps"}, use_bin_type=True)

    try:
        normalize_packet(payload, ("192.168.0.200", 1883), settings)
    except PacketError as exc:
        assert "did" in str(exc)
    else:
        raise AssertionError("PacketError not raised")


def test_normalize_packet_msgpack_rejects_unknown_tp() -> None:
    settings = ReceiverSettings()
    payload = msgpack.packb({"did": "mid-tier-01", "sid": "s001", "tp": "radar"}, use_bin_type=True)

    try:
        normalize_packet(payload, ("192.168.0.200", 1883), settings)
    except PacketError as exc:
        assert "tp" in str(exc)
    else:
        raise AssertionError("PacketError not raised")


def test_normalize_packet_json_still_works_after_msgpack_added() -> None:
    """JSON senders (SCRAPS-001) must still parse correctly."""
    settings = ReceiverSettings()
    payload = json.dumps(
        {
            "source": "gps-test-feed",
            "source_session": "esp32-gps-bench",
            "device_id": "gps-01",
            "captured_at": "2026-05-25T22:57:46Z",
        }
    ).encode("utf-8")

    normalized = normalize_packet(payload, ("192.168.0.113", 40000), settings)

    assert normalized.source_type == "gps"
    assert normalized.device_id == "gps-01"


def test_normalize_packets_protobuf_expands_frame_into_raw_topics() -> None:
    settings = ReceiverSettings()
    frame = TelemetryFrame(
        version=1,
        device_id="MID-001",
        base_timestamp_us=1_718_948_400_000_000,
        session_id=42,
    )
    frame.gps.count = 2
    frame.gps.sample_period_us = 100_000
    frame.gps.lat_1e7.extend([351234567, 351234890])
    frame.gps.lon_1e7.extend([-801234567, -801234120])
    frame.gps.alt_mm.extend([123450, 123550])
    frame.gps.speed_cms.extend([2500, 2600])
    frame.gps.heading_cdeg.extend([9000, 9150])

    frame.imu.count = 1
    frame.imu.sample_period_us = 20_000
    frame.imu.accel_x.extend([100])
    frame.imu.accel_y.extend([-200])
    frame.imu.accel_z.extend([1000])
    frame.imu.gyro_x.extend([1234])
    frame.imu.gyro_y.extend([-567])
    frame.imu.gyro_z.extend([0])
    frame.imu.quat_period_us = 20_000
    frame.imu.quat_w.extend([32767])
    frame.imu.quat_x.extend([0])
    frame.imu.quat_y.extend([0])
    frame.imu.quat_z.extend([0])

    can_msg = frame.can.messages.add()
    can_msg.dt_us = 33_000
    can_msg.can_id = 0x1E5
    can_msg.data = bytes([1, 2, 3, 4])

    normalized_packets = normalize_packets(
        frame.SerializeToString(),
        ("192.168.0.71", 1883),
        settings,
        received_at="2026-06-20T09:00:00+00:00",
    )

    assert len(normalized_packets) == 5
    assert [packet.source_type for packet in normalized_packets] == ["gps", "gps", "imu", "can", "session"]

    receipt = normalized_packets[4]  # a session frame gets a receipt for the session tracker
    assert receipt.topic == "telemetry.session"
    assert receipt.message_type == "frame"
    assert receipt.session_id == "42:MID-001"
    assert receipt.payload == {"base_timestamp_us": 1_718_948_400_000_000, "gps": 2, "gps_source": "phone", "imu": 1, "imu_missing": 0, "can": 1}

    gps_packet = normalized_packets[0]
    assert gps_packet.topic == "telemetry.raw.gps"
    assert gps_packet.source_session == "42"
    assert gps_packet.session_id == "42:MID-001"
    assert gps_packet.payload["latitude"] == 35.1234567
    assert gps_packet.payload["ground_speed_kph"] == 90.0
    assert gps_packet.payload["heading_deg"] == 90.0
    assert gps_packet.captured_at == "2024-06-21T05:40:00+00:00"

    imu_packet = normalized_packets[2]
    assert imu_packet.topic == "telemetry.raw.imu"
    assert round(imu_packet.payload["accel_m_s2"]["x"], 6) == round(0.1 * 9.80665, 6)
    assert imu_packet.payload["quaternion"]["w"] == 1.0

    can_packet = normalized_packets[3]
    assert can_packet.topic == "telemetry.raw.can"
    assert can_packet.payload["can_id"] == 0x1E5
    assert can_packet.payload["data"] == [1, 2, 3, 4]
    assert can_packet.payload["dlc"] == 4

    # every sample names its frame, so consumers can regroup it against the receipt
    assert {p.payload["base_timestamp_us"] for p in normalized_packets} == {1_718_948_400_000_000}


def test_dongle_gps_section_is_preferred_over_phone_gps() -> None:
    settings = ReceiverSettings()
    frame = TelemetryFrame(version=1, device_id="phone-x", base_timestamp_us=1_718_948_400_000_000, session_id=7)
    frame.gps.count = 1
    frame.gps.sample_period_us = 1_000_000
    frame.gps.dt_us.extend([400_000])
    frame.gps.lat_1e7.extend([351234567])
    frame.gps.lon_1e7.extend([-801234567])
    d = frame.dongle_gps
    d.count = 3
    d.sample_period_us = 100_000
    d.dt_us.extend([50_000, 150_000, 250_000])
    d.lat_1e7.extend([351234000, 351234100, 351234200])
    d.lon_1e7.extend([-801234000, -801234100, -801234200])
    d.fix_type.extend([3, 3, 2])
    d.num_sats.extend([14, 14, 9])
    d.hacc_mm.extend([600, 650, 2400])

    packets = normalize_packets(frame.SerializeToString(), ("192.168.0.71", 1883), settings)

    gps = [p for p in packets if p.source_type == "gps"]
    assert len(gps) == 3
    assert {p.payload["gps_source"] for p in gps} == {"dongle"}
    assert gps[0].payload["latitude"] == 35.1234
    assert gps[0].payload["fix_type"] == 3
    assert gps[2].payload["hacc_m"] == 2.4
    assert gps[1].captured_at == "2024-06-21T05:40:00.150000+00:00"
    receipt = packets[-1]
    assert receipt.payload["gps"] == 3 and receipt.payload["gps_source"] == "dongle"


def test_empty_dongle_gps_section_falls_back_to_phone_gps() -> None:
    settings = ReceiverSettings()
    frame = TelemetryFrame(version=1, device_id="phone-x", base_timestamp_us=1_718_948_400_000_000, session_id=7)
    frame.gps.count = 1
    frame.gps.sample_period_us = 1_000_000
    frame.gps.lat_1e7.extend([351234567])
    frame.gps.lon_1e7.extend([-801234567])
    frame.dongle_gps.count = 0

    packets = normalize_packets(frame.SerializeToString(), ("192.168.0.71", 1883), settings)

    gps = [p for p in packets if p.source_type == "gps"]
    assert [p.payload["gps_source"] for p in gps] == ["phone"]


def test_normalize_packet_rejects_batched_protobuf_single_message_api() -> None:
    settings = ReceiverSettings()
    frame = TelemetryFrame(
        version=1,
        device_id="MID-001",
        base_timestamp_us=1_718_948_400_000_000,
    )
    frame.gps.count = 2
    frame.gps.sample_period_us = 100_000
    frame.gps.lat_1e7.extend([351234567, 351234890])
    frame.gps.lon_1e7.extend([-801234567, -801234120])

    try:
        normalize_packet(frame.SerializeToString(), ("192.168.0.71", 1883), settings)
    except PacketError as exc:
        assert "multiple messages" in str(exc)
    else:
        raise AssertionError("PacketError not raised")


def test_session_events_route_to_session_topic_not_gps() -> None:
    settings = ReceiverSettings()
    packet = {
        "source": "phone-gateway:session",
        "device_id": "phone-1",
        "source_session": "1793724925000",
        "message_type": "session_start",
        "captured_at": "2026-11-03T17:00:00Z",
        "mode": "race",
    }
    normalized = normalize_packet(json.dumps(packet).encode(), ("10.0.0.1", 1883), settings)
    assert normalized.source_type == "session"
    assert normalized.topic == "telemetry.session"
    assert normalized.message_type == "session_start"
    assert normalized.session_id == "1793724925000:phone-1"


def test_lap_anchor_still_routes_to_gps() -> None:
    settings = ReceiverSettings()
    packet = {
        "source": "phone-gateway:gps",
        "device_id": "phone-1",
        "source_session": "1793724925000",
        "message_type": "lap_anchor",
        "latitude": 42.5,
        "longitude": -83.0,
    }
    normalized = normalize_packet(json.dumps(packet).encode(), ("10.0.0.1", 1883), settings)
    assert normalized.topic == "telemetry.raw.gps"
    assert normalized.session_id == "1793724925000:phone-1"


def test_gps_fixes_use_dt_us_when_present() -> None:
    settings = ReceiverSettings()
    frame = TelemetryFrame(version=1, device_id="phone-1", base_timestamp_us=1_793_000_000_000_000, session_id=7)
    frame.gps.count = 2
    frame.gps.sample_period_us = 500_000
    frame.gps.dt_us.extend([120_000, 930_000])
    frame.gps.lat_1e7.extend([425000000, 425000100])
    frame.gps.lon_1e7.extend([-830000000, -830000100])
    packets = normalize_packets(frame.SerializeToString(), ("10.0.0.1", 1883), settings)
    # the real offsets, not the 0 / 500 ms nominal grid
    assert [p.captured_at[-15:] for p in packets if p.source_type == "gps"] == ["20.120000+00:00", "20.930000+00:00"]


def test_frames_outside_a_session_get_no_receipt() -> None:
    frame = TelemetryFrame(version=1, device_id="logger-1", base_timestamp_us=1_793_000_000_000_000)
    frame.gps.count = 1
    frame.gps.sample_period_us = 1_000_000
    frame.gps.lat_1e7.append(425000000)
    frame.gps.lon_1e7.append(-830000000)
    packets = normalize_packets(frame.SerializeToString(), ("10.0.0.1", 1883), ReceiverSettings())
    assert [p.source_type for p in packets] == ["gps"]
    assert packets[0].source_session == "proto-live"


def test_user_comes_only_from_a_per_user_topic() -> None:
    from kreceiver_proto.receiver_app import user_from_topic

    assert user_from_topic("telemetry/ingest/abc123", "telemetry/ingest") == "abc123"
    assert user_from_topic("telemetry/ingest", "telemetry/ingest") is None
    assert user_from_topic("telemetry/ingest/a/b", "telemetry/ingest") is None
    assert user_from_topic("telemetry/ingest/", "telemetry/ingest") is None
    assert user_from_topic("other/abc", "telemetry/ingest") is None


def test_stamped_user_reaches_record_and_headers() -> None:
    from dataclasses import replace as dc_replace

    packet = {"source": "phone-gateway:session", "device_id": "phone-1", "source_session": "1",
              "message_type": "session_start", "user_sub": "spoofed"}
    normalized = dc_replace(normalize_packet(json.dumps(packet).encode(), ("h", 1), ReceiverSettings()), user_sub="abc123")
    backend = InMemoryPubSubBackend()
    publish_normalized(backend, normalized)
    message = next(backend.subscribe("telemetry.session"))
    record = json.loads(message.payload)
    assert record["user_sub"] == "abc123"  # the stamp, not the payload's claim
    assert record["payload"]["user_sub"] == "spoofed"
    assert message.headers["x-user-sub"] == "abc123"


def test_unstamped_messages_carry_no_user_header() -> None:
    packet = {"source": "logger:gps", "device_id": "d", "source_session": "s", "latitude": 1.0, "longitude": 2.0}
    backend = InMemoryPubSubBackend()
    publish_normalized(backend, normalize_packet(json.dumps(packet).encode(), ("h", 1), ReceiverSettings()))
    message = next(backend.subscribe("telemetry.raw.gps"))
    assert "x-user-sub" not in message.headers
    assert json.loads(message.payload)["user_sub"] is None


def test_registry_heartbeat_carries_the_account_and_repeats_only_after_the_interval(monkeypatch) -> None:
    import io
    from dataclasses import replace as _replace

    from kreceiver_proto import receiver_app

    sent: list[dict] = []

    def fake_urlopen(req, timeout):
        sent.append(json.loads(req.data))
        return io.BytesIO(b'{"created": false, "owner_email": "a@example.com", "owner_conflict": false}')

    clock = [1000.0]
    monkeypatch.setattr(receiver_app.urllib.request, "urlopen", fake_urlopen)
    monkeypatch.setattr(receiver_app.time, "monotonic", lambda: clock[0])
    monkeypatch.setattr(receiver_app, "_last_heartbeat", {})
    settings = _replace(ReceiverSettings(), registry_url="http://registry")

    receiver_app._register_device("phone-1", "sub-a", settings)
    receiver_app._register_device("phone-1", "sub-a", settings)  # within the interval: skipped
    receiver_app._register_device("phone-1", "sub-b", settings)  # another account: sent
    clock[0] += receiver_app.HEARTBEAT_EVERY_S
    receiver_app._register_device("phone-1", "sub-a", settings)  # interval passed: sent again
    assert sent == [
        {"device_id": "phone-1", "user_sub": "sub-a"},
        {"device_id": "phone-1", "user_sub": "sub-b"},
        {"device_id": "phone-1", "user_sub": "sub-a"},
    ]


def test_frame_lags_come_from_the_receipt() -> None:
    from datetime import UTC, datetime

    from kreceiver_proto.receiver_app import frame_lags

    frame = TelemetryFrame(version=1, device_id="phone-1", base_timestamp_us=1_793_000_000_000_000, session_id=7)
    frame.gps.count = 1
    frame.gps.sample_period_us = 1_000_000
    frame.gps.lat_1e7.append(425000000)
    frame.gps.lon_1e7.append(-830000000)
    # the frame ends at 07:33:21; received 2.5 s later, published 0.25 s after that
    packets = normalize_packets(frame.SerializeToString(), ("10.0.0.1", 1883), ReceiverSettings(),
                                received_at="2026-10-26T07:33:23.500000+00:00")
    now = datetime(2026, 10, 26, 7, 33, 23, 750000, tzinfo=UTC)
    assert frame_lags(packets, now) == (2.5, 0.25)
    assert frame_lags([p for p in packets if p.source_type != "session"], now) is None


def test_frame_with_only_dongle_gps_is_accepted() -> None:
    # e.g. the first second of a recording, before phone GPS or IMU samples arrive
    frame = TelemetryFrame(version=1, device_id="phone-x", base_timestamp_us=1_718_948_400_000_000, session_id=7)
    d = frame.dongle_gps
    d.count = 2
    d.sample_period_us = 100_000
    d.dt_us.extend([50_000, 150_000])
    d.lat_1e7.extend([351234000, 351234100])
    d.lon_1e7.extend([-801234000, -801234100])
    d.fix_type.extend([3, 3])

    packets = normalize_packets(frame.SerializeToString(), ("192.168.0.71", 1883), ReceiverSettings())

    gps = [p for p in packets if p.source_type == "gps"]
    assert len(gps) == 2 and {p.payload["gps_source"] for p in gps} == {"dongle"}
    assert packets[-1].payload["gps"] == 2


def test_upload_lag_of_a_frame_sent_before_its_window_ends_is_zero() -> None:
    from datetime import UTC, datetime

    from kreceiver_proto.receiver_app import frame_lags

    frame = TelemetryFrame(version=1, device_id="phone-1", base_timestamp_us=1_793_000_000_000_000, session_id=7)
    frame.gps.count = 1
    frame.gps.sample_period_us = 1_000_000
    frame.gps.lat_1e7.append(425000000)
    frame.gps.lon_1e7.append(-830000000)
    # the last frame of a recording: window ends 07:33:21, sent and received at 07:33:20.6
    packets = normalize_packets(frame.SerializeToString(), ("10.0.0.1", 1883), ReceiverSettings(),
                                received_at="2026-10-26T07:33:20.600000+00:00")
    now = datetime(2026, 10, 26, 7, 33, 20, 700000, tzinfo=UTC)
    upload, done = frame_lags(packets, now)
    assert upload == 0.0 and abs(done - 0.1) < 1e-9


def test_filled_imu_points_are_not_published_as_samples() -> None:
    frame = TelemetryFrame(version=1, device_id="MID-001", base_timestamp_us=1_718_948_400_000_000)
    frame.imu.count = 3
    frame.imu.sample_period_us = 20_000
    for channel in (frame.imu.accel_x, frame.imu.accel_y, frame.imu.accel_z,
                    frame.imu.gyro_x, frame.imu.gyro_y, frame.imu.gyro_z):
        channel.extend([1, 2, 3])
    frame.imu.missing.extend([1])

    packets = normalize_packets(frame.SerializeToString(), ("192.168.0.71", 1883), ReceiverSettings())

    imu = [packet for packet in packets if packet.source_type == "imu"]
    assert [packet.captured_at for packet in imu] == ["2024-06-21T05:40:00+00:00", "2024-06-21T05:40:00.040000+00:00"]
