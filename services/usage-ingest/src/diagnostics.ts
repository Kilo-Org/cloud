// Keep formatting, optional runtime metadata and log sinks outside delivery semantics.
export function logSafely(level: 'info' | 'warn', fields: () => object): void {
  try {
    console[level](JSON.stringify({ level, ...fields() }));
  } catch {
    // A diagnostic failure must not cause a second publication or change disposition.
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object'
    ? (value as Record<string, unknown>)
    : undefined;
}

function nonNegativeInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function queueMetrics(value: unknown): object {
  try {
    const metrics = record(record(record(value)?.metadata)?.metrics);
    if (!metrics) return {};
    const count = nonNegativeInteger(metrics.backlogCount);
    const bytes = nonNegativeInteger(metrics.backlogBytes);
    const oldest = metrics.oldestMessageTimestamp;
    return {
      ...(count === undefined ? {} : { queue_backlog_count: count }),
      ...(bytes === undefined ? {} : { queue_backlog_bytes: bytes }),
      ...(oldest instanceof Date && Number.isFinite(oldest.getTime())
        ? { queue_oldest_message_at_ms: oldest.getTime() }
        : {}),
    };
  } catch {
    return {};
  }
}

/** `DOMException` is not always an `Error` instance across realms. */
export function errorName(error: unknown): string {
  return typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    typeof error.name === 'string'
    ? error.name
    : typeof error;
}

/**
 * `fields` is added after `usage_id` on both events; tagged ingress passes its `usage_kind`.
 * With `exclusive`, a failed registration logs only the unregistered event, with the error's
 * name, never a later completion; /usage leaves it off and keeps its existing output.
 */
export function observeEnqueueCompletion(
  pending: Promise<unknown>,
  sendStartedAt: number,
  usageId: string,
  ctx: ExecutionContext | undefined,
  { fields = {}, exclusive = false }: { fields?: object; exclusive?: boolean } = {}
): void {
  if (!ctx) return;
  let registered = true;
  const complete = (outcome: string) => {
    if (registered || !exclusive) logCompletion(sendStartedAt, usageId, outcome, fields);
  };
  const observed = pending.then(
    () => complete('accepted'),
    () => complete('unavailable')
  );
  try {
    ctx.waitUntil(observed);
  } catch (error) {
    // The handlers above run only after this catch, so they see `registered` already false.
    // Only the error name is logged: its message is runtime text.
    registered = false;
    logSafely('warn', () => ({
      event: 'usage_ingest_enqueue_observation_unregistered',
      usage_id: usageId,
      ...fields,
      ...(exclusive ? { error_name: errorName(error) } : {}),
    }));
  }
}

function logCompletion(
  sendStartedAt: number,
  usageId: string,
  outcome: string,
  fields: object
): void {
  logSafely(outcome === 'accepted' ? 'info' : 'warn', () => ({
    event: 'usage_ingest_enqueue_observed',
    usage_id: usageId,
    ...fields,
    outcome,
    send_duration_ms: Math.round(performance.now() - sendStartedAt),
  }));
}
