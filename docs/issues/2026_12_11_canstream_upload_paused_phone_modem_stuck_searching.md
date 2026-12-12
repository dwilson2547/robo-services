# Issue: CANStream upload paused mid-drive; the phone's modem lost 5G and stayed "Searching"

**Date:** 2026-12-11
**Component:** the phone's cellular modem (not CANStream); CANStream 0.6.0 `mqtt/Publisher.kt` reconnect timing
**Symptoms:**
- Live upload stopped about 5 minutes into a drive (music streaming at the same time).
- The phone showed no mobile data and would not reconnect until airplane mode was
  turned on and off.

**Outcome:** nothing lost. The session (registry `sessions.id` 68717, 12:10:05–12:28:39
EST) has 1115 of 1115 frames; the gap arrived after the phone was back online.

---

## Timeline (verified: phone `dumpsys activity service com.android.phone/.TelephonyDebugService`, logcat, registry `session_frames`)

| Time (EST) | What |
|---|---|
| 12:15:36 | Last frame received live (captured 12:15:31; ~6 s lag is normal for this pipeline) |
| 12:15:41 | Modem reports `LOST_CONNECTION` on both data bearers (internet and IMS) at once, on 5G standalone (`NR_SA`), with `tearDownReason=NONE` |
| 12:15:42–44 | Two data re-setups fail (`NOT_SPECIFIED`); voice registration goes out of service |
| 12:15:45 | Fully out of service; network name "(Searching)" |
| 12:15:45–12:22:25 | Stays `NOT_REG_SEARCHING` (LTE and NR scans) for 6 min 40 s |
| 12:22:25 | Airplane mode on: radio powered off |
| 12:22:32 | Airplane off: registered on LTE in about 2 s; internet bearer up at 12:22:33 |
| 12:24:21 | Backlog starts arriving, oldest first, ~7–8 frames/s |
| 12:26:05 | Caught up; live again |

Wi-Fi was off for the drive, so cellular was the only path.

## Why it is not CANStream (verified)

- No crash, ANR or tombstone in the dropbox since the phone booted (2026-12-09); the crash
  log buffer is empty; `system_server` was not restarted.
- CANStream's process (`ApplicationExitInfo`) has been alive since 2026-12-10 20:30, so it
  did not die during the drive.
- The failure is the modem losing its registration, voice included. An app has no way to
  do that; airplane mode fixed it because it power-cycles the modem.
- The phone's earlier `LOST_CONNECTION` drops (12-09 to 12-11) all carry
  `CONNECTIVITY_SERVICE_UNWANTED` (Wi-Fi taking over at home). This is the only one in the
  phone's log that also took IMS down and was followed by no service.

## The 1 min 48 s after the network returned (hypothesis, timing fits)

The backlog started 108 s after mobile data was back. `Publisher.run()` retries a failed
connect with backoff 5 s doubling to a 120 s cap and does not listen for network changes.
Retries from 12:15:41 land near +5, +15, +35, +75, +155, +275, +395 and +515 s; +395 s
(12:22:16) is just before data returned and +515 s (12:24:16) is 5 s before the first
frame arrived. The app logs nothing in a release build, so its connect attempts can't be
read back to settle this.

**Fixed in CANStream 0.6.1** (canstream PR #10, released 2026-12-11): a default-network
callback ends the retry wait as soon as a network becomes the default, regains
validation, or stops being blocked for the app, and restarts the backoff at 5 s. On this
outage the cellular network was torn down (netId 115 at 12:15:41) and a new one came up
(netId 120 at 12:22:32.9), which is the `onAvailable` case.

**Checked on the phone, 2026-12-11 21:30–21:41 EST** (registry session 69834, GPS-only
trip on 0.6.1). CANStream's own network was cut for 5 min with
`cmd connectivity set-package-networking-enabled false com.robo.phonegateway` (firewall
chain OEM_DENY_3; Wi-Fi stayed up), then restored.
- The first connect attempt started 10 ms after the restore. Phone logcat shows networking
  enabled at 21:35:59.514 and the upload-token keystore signing, which every attempt does,
  at 21:35:59.524.
- The first queued frame reached the registry about 1 s after the restore (host and
  cluster clocks), and the 225 queued frames all arrived within about a second.
- Nothing else about the network changed, so this was the blocked-status path, and
  OEM_DENY_3 does trigger it.
- The old retry schedule would have fired at about 21:36:06 anyway. That is an estimate
  from the spacing of earlier attempts. So this run proves the wake-up works but saved
  little time.
- The new-network (`onAvailable`) path, which this outage needed, has not been tested on
  the phone yet.

Same run, a separate behaviour that 0.6.1 does not change: for the first ~97 s of the cut,
the app still treated the old connection as up (keepalive 60 s). The client refused the 82
frames from that time (`frames_not_sent: 82`). The cause is Paho's in-flight limit. Paho
1.2.5's `ClientState.send` throws `MAX_INFLIGHT` once 10 publishes await their ack, and
canstream's fake-broker test fails the same way with the limit at 10. The frame log kept the
frames, and the catch-up worker sent all 82 two minutes after Stop, giving 429/429.

**Fixed in CANStream 0.6.2** (canstream PR #11), for patchy coverage in general:
- A connection is dropped as soon as Android reports the network lost or blocked, or after
  15 s with no ack while frames wait (weak signal, where Android reports nothing).
- 60 frames may await their ack, up from 10.
- Retries come at least every 20 s, down from 2 min.

The same 5-minute block on 0.6.2 (session 70265, 22:16–22:22 EST) gave these results:
- The first retry came 5 s after the cut, against ~97 s before.
- Retries came every 20–40 s.
- All 313 frames from the cut arrived about 0.5 s after the restore.
- The trip ended at 363/363 with 0 not sent, without the catch-up.

The 15 s stall check has only been tested against a test broker.

## If the modem sticks again

It is a modem/network state (5G SA losing a cell and not recovering), seen once here.
Airplane on/off is the fix. If it recurs, check whether it happens at the same place on
the route (the session's GPS) and consider setting the phone's network mode to LTE/5G NSA
for drives.
