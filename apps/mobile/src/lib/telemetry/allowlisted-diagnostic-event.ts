/** Shared allowlisted projection for fixed-message telemetry diagnostics; SDK-free and total. */
const SHARED_EVENT_FIELDS = new Set(
  'event_id timestamp platform level release dist environment sdk message'.split(' ')
);
/** True only for an event carrying the diagnostic's fixed message. */
export function isFixedMessageEvent(event: unknown, message: string): boolean {
  // SAFETY: only `message` is read, and a non-object has none of its own.
  return (event as { message?: unknown } | null | undefined)?.message === message;
}
type ProjectionSpec = {
  message: string;
  additionalFields: Readonly<Record<string, true>>;
  rewriteFields: (fields: Record<string, unknown>) => Record<string, unknown> | null;
};
/** Rebuild a fixed-message diagnostic from its shared and owned allowlists. */
export function projectAllowlistedDiagnosticEvent<T>(event: T, spec: ProjectionSpec): T | null {
  if (!isFixedMessageEvent(event, spec.message)) {
    return null;
  }
  // SAFETY: The SDK supplies the event object. Only allowlisted fields are read.
  const fields = event as Record<string, unknown>;
  const rewritten = spec.rewriteFields(fields);
  if (rewritten === null) {
    return null;
  }
  const projected: Record<string, unknown> = {};
  for (const key of Object.keys(fields)) {
    if (SHARED_EVENT_FIELDS.has(key) || Object.hasOwn(spec.additionalFields, key)) {
      projected[key] = fields[key];
    }
  }
  projected.message = spec.message;
  Object.assign(projected, rewritten);
  // SAFETY: `projected` is the shipped event type's own key set, rebuilt.
  return projected as T;
}
