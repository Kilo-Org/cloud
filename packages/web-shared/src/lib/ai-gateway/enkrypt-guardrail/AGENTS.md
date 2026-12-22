# Enkrypt input scans

Best effort by design ([#19429](https://github.com/Kilo-Org/cloud/pull/19429)).
Change these policies only when explicitly requested.

- **Scope:** From unknown tools and parts, extract only `name`, `description`,
  `text` and `content`. Exclude credentials, headers, plugin settings, shell
  environments, predictions and prompt variables.
- **Failures:** A blocking detection overrides errors. Fail closed on invalid
  config, missing credentials, 401/403, oversized scan units or extraction
  failures. Fail open on rate limits, timeouts, network and detector errors,
  and other HTTP errors. No retries.
- **Capacity:** Share one approximate gateway-wide minute limit. Scan serially
  per request: conversation, system, tools, newest first within each. Stop at
  any cached or fresh block. Log-only scans follow under the same deadline.
- **Cache:** Scope verdicts by organization. Batch reads and usage records;
  write each verdict immediately. Cache fail-open results briefly. Never cache
  unsent units.
