# Issue: the wheel-slip metric computed from rows that had no wheel speeds

**Date:** 2026-12-13
**Service:** drive-summary (metrics 7)
**Severity:** Medium — a shipped metric silently read as null for every drive

---

## Symptom

Metrics 7 added the wheel-slip reference (`wheel_slip`: front-minus-rear and wheels against
GPS) with the wheel-speed roles deployed and one Impala session rerun'd so its
`telemetry.vehicle_state` rows carried all four wheel speeds. The stored summary still said
`wheel_slip: null` — no error anywhere, the summary's `rerun` stamp proving it was the rerun's
own write, and the rows in Timescale demonstrably populated (58,744 of 58,747 rows).

## Root cause

Two lists that must agree did not. `metrics.py` read `wheel_fl..rr_kph` off its rows
(`ROLE_COLUMNS` grew with the new roles), but the rows came from `ROW_COLUMNS` in
`drive_summary/app/main.py` — the SELECT list for the Timescale query — which nobody extended.
`summarise()` reads leniently with `r.get(column)`, so missing columns are indistinguishable
from a vehicle without the roles: the metric computed honestly from nothing, and null is the
correct answer to a different question. The rerun service inherits the same query
(`live_summary.main.session_rows`), so its summaries were wrong the same way.

## Resolution

- The four columns joined `ROW_COLUMNS` (`5471f02`).
- `test_the_row_query_feeds_every_role_the_metrics_read` fails if the two lists drift apart
  again: `set(ROLE_COLUMNS) <= set(ROW_COLUMNS)`.
- Metrics version 8 bumps so every v7 summary recomputes with the wheels in hand — the
  version bump is the only thing that flushes computed-but-wrong summaries, because the
  PENDING pass keys on `ss.version < %(version)s`.

## Lesson for the next metric

When a summary metric reads a new column, check the whole read path: the row query
(`ROW_COLUMNS`), the snapshot builder (vehicle_state), and the role list that feeds it. A null
produced by a missing SELECT column looks exactly like a vehicle without the data — verify a
new metric against a drive that has the data before bumping the version.
