# Enkrypt input scans

These guardrails are best effort. Treat changes to what gets scanned, what
blocks inference, or how much shared capacity a request can use as policy
changes, even when proposed as hardening or latency improvements. See
[#19429](https://github.com/Kilo-Org/cloud/pull/19429).

## What to send

Forwarding a field to the model provider does not imply sending it to Enkrypt.
In `request-text.ts`, extract selected text from unknown tools and parts
(`name`, `description`, `text`, `content`) rather than serializing entire
objects. Tool headers, credentials, plugin settings and shell environments
must stay out of scan payloads. Adding a new text source, such as prediction
content or prompt variables, needs an explicit scope decision.

## What blocks inference

- A blocking detector that fires wins even if another detector errors.
- In `detect.ts`, a rate-limited call, scan timeout, network failure, detector error
  or Enkrypt HTTP error other than 401/403 fails open. This includes 400 and
  402. Do not retry within the request: retries add load during an outage.
- Invalid configuration, missing or rejected credentials (401/403), a locally
  oversized scan unit and unexpected extraction failures still fail closed.
  A client disconnect stops work. Log-only detectors never gate inference.

## How to share capacity

- `call-counter.ts` estimates one gateway-wide minute budget without waiting
  for Redis. Keying the limit by organization would multiply capacity with
  each active organization. Verdict cache keys **are** organization-scoped.
- Run one Enkrypt call per request at a time: conversation, system, then
  tools, newest unit first within each part. A cached or fresh block stops
  the blocking scan. Do not start speculative calls. The separate log-only
  scan follows even after a block, using the same deadline.
- Batch verdict **reads** and usage records. Start each verdict **write** as
  its call finishes so another request can reuse it while the scan continues.
  Use a short-lived allow for attempted calls that fail open or log an error
  (`isFailedAllow` in `verdict-cache.ts`). Never cache an unsent unit, whether
  skipped after a block, rate limited or out of time.
