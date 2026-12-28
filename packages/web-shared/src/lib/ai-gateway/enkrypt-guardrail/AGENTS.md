# Enkrypt input scans

Scans are best effort by design. Do not turn an Enkrypt outage into an inference
outage or let one request monopolize shared capacity. Follow the [gateway change
policy](../../../../AGENTS.md#gateway-policy-changes) and [balance and billing
rules](../../../../AGENTS.md#admission-and-billing).

- **Scope:** Scan model-visible text, including tool results. Text documents and
  files are decoded and scanned; images, audio, and video are represented by an
  omission marker. For unknown tools and parts, keep the `name`, `description`,
  `text` and `content` fallback narrow. Never serialize whole unknown objects:
  credentials, headers, plugin settings, shell environments, predictions and
  prompt variables are out of scope.
- **Blocking:** A detection wins over detector errors. Fail open on rate limits,
  detection timeouts, network and detector errors, and HTTP errors except 401/403.
  Do not retry detection. Fail closed on preparation failures, invalid saved
  detectors, missing or unreadable credentials (including key-read timeout),
  401/403, oversized scan units, and document or file attachments whose text
  cannot be decoded locally (including malformed data-URL metadata). Malformed
  outer settings disable scanning and are reported; see `settings.ts`.
- **Capacity:** Share one approximate gateway-wide minute limit. Scan one unit
  at a time per request: conversation, system, tools, newest first within each.
  When no cached block already rejects the request, a blocking scan checks an
  unscannable attachment before any Enkrypt call, so the request fails closed
  without billing scans; its verdict is not cached. A cached or fresh block
  stops the blocking pass. Log-only scans follow even after a block and share
  the remaining deadline. Their results never gate inference; shared
  preparation can still fail before the passes split.
- **Cache:** Scope verdicts by organization. Batch reads and usage records, but
  start each verdict write immediately so other requests can reuse it. When a
  sent call fails open, cache its allow briefly. Never cache unsent units (rate
  limit, expired deadline or earlier block). A block supersedes an allow, never
  the reverse. Do not extend blocks on repeated hits.
