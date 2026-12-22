# Enkrypt input scans

Scans are best effort by design. Do not turn an Enkrypt outage into an inference
outage or let one request monopolize shared capacity. Follow the [gateway change
policy](../../../../AGENTS.md#gateway-policy-changes) and [balance and billing
rules](../../../../AGENTS.md#admission-and-billing).

- **Scope:** Scan model-visible text, including tool results. For unknown tools
  and parts, keep the `name`, `description`, `text` and `content` fallback narrow.
  Never serialize whole unknown objects: credentials, headers, plugin settings,
  shell environments, predictions and prompt variables are out of scope.
- **Blocking:** A detection wins over detector errors. Fail open on rate limits,
  detection timeouts, network and detector errors, and HTTP errors except 401/403.
  Do not retry detection. Fail closed on extraction failures, invalid saved
  detectors, missing or unreadable credentials (including key-read timeout),
  401/403 and oversized scan units. Malformed outer settings disable scanning
  and are reported; see `settings.ts`.
- **Capacity:** Share one approximate gateway-wide minute limit. Scan one unit
  at a time per request: conversation, system, tools, newest first within each.
  A cached or fresh block stops the blocking pass. Log-only scans follow even
  after a block, share the remaining deadline and never gate inference.
- **Cache:** Scope verdicts by organization. Batch reads and usage records, but
  start each verdict write immediately so other requests can reuse it. Cache
  failed-open attempts briefly to reduce load; never cache skipped units. A block
  supersedes an allow, never the reverse. Do not extend blocks on repeated hits.
