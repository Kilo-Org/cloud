# @kilocode/cloud-agent-sdk

## Notification projection

`projectKilo2Notification` turns synthetic notification messages into notices,
except for cloud-originated prompts whose metadata `source` is one of
`callback`, `review`, `wakeup`, `queued`, or `optimistic`. These message
classifications must remain user turns even when their metadata matches the
notice or instruction schemas, or their text is a reminder-only system block,
so they bypass both notice and reminder projection.

## Debounced reader lifecycle

`createDebouncedReader` coalesces invalidations into a single scheduled read or
an in-flight read.

- Invalidations arriving while a timer is pending or a read is in flight are
  coalesced: at most one timer is scheduled and no concurrent reads run. An
  invalidation during an in-flight read marks it dirty, so a follow-up read is
  scheduled with `dirtyDelay` after the in-flight read settles.
- The retry budget resets to zero whenever `handleValue` returns `true` and
  whenever `invalidate()` is called. Failed reads retry at most `maxRetries`
  times with 500 ms exponential backoff. `handleValue` returning `false` neither
  consumes a retry nor resets the budget.
- If a read fails after an invalidation marked it dirty while in flight,
  `onError` is suppressed and no retry is consumed; the dirty follow-up is
  scheduled after `dirtyDelay` instead.
- `invalidate()` marks an in-flight read dirty without aborting it. `stop()`
  aborts the in-flight `AbortSignal`, ignores its later result or rejection,
  clears pending timer and read state, calls `onStop`, and makes subsequent
  `invalidate()` calls no-ops until `start()`.
- Calling `start()` after `stop()` schedules a fresh read without waiting for
  the previously aborted promise; stale results or errors from the old request
  never reach `handleValue` or `onError`.
