# Session metrics bounded window and running cost

Session Ingest emits session metrics when a session closes. The close-path scan reads only
the newest stored rows that fit within fixed row and byte ceilings
(`SESSION_METRICS_WINDOW_MAX_ROWS` and `SESSION_METRICS_WINDOW_MAX_BYTES` in
`services/session-ingest/src/dos/session-metrics-window.ts`). That keeps one emission
bounded in Durable Object time and memory. When a stored running assistant cost total is
available, it keeps `totalCost` exact for any session length; otherwise the close path seeds
that total within the same read budget and falls back to the bounded window total if the seed
cannot finish.

## When `metricsBounded` is true

`metricsBounded` is true when the counted figures cover only part of the session. The
emitting scan sets it when any of these happens:

- The row ceiling is reached while an older counted (`message` or `part`) row still exists.
- The byte ceiling stops the scan before it reaches the older rows.
- A row body is dropped because it is R2-offloaded, empty, or exceeds the per-row byte
  limit (`SESSION_METRICS_WINDOW_MAX_ROW_BYTES`).

Single-row metadata items such as `session` and `kilo_meta` are read by item id, so their
age does not make a read bounded. Time to first response is omitted when the scan is
bounded.

## `totalCost` when bounded

The stored running assistant cost total (`runningAssistantCostUsd`) is the exact figure
when present. If the session has no stored total, the close path seeds it from the stored
message rows using the same row and byte budget as the metrics window:

- When the seed completes within that budget, the seeded total becomes the session's
  running total and is used for `totalCost`.
- When the seed cannot finish within the budget, the bounded window total is used for
  `totalCost`, and the partial seed is not stored.

For an unbounded read, `totalCost` is recomputed from the counted rows, and the stored
running total is created or corrected from that recomputation.

## Analytics Engine export

In the O11Y Analytics Engine data point, `double12` is `metricsBounded` (`1` when the
counted figures cover only part of the session, `0` otherwise). The structured stream record
keeps the same value as `metrics_bounded`.
