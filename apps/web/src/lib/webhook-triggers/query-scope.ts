/** The viewer scope stored inside every webhook trigger list query key. */
export type WebhookTriggerViewerScope = {
  viewerId: string;
  viewerSession: string | null;
  identityReset: number;
};

type WebhookTriggerQueryArgs = Record<string, unknown> & {
  webhookTriggerScope?: unknown;
};

function getQueryArgs(queryKey: readonly unknown[]): WebhookTriggerQueryArgs | null {
  const args = queryKey[queryKey.length - 1];
  return typeof args === 'object' && args !== null && !Array.isArray(args)
    ? (args as WebhookTriggerQueryArgs)
    : null;
}

/**
 * Adds the viewer scope to a tRPC query key while keeping its two-element path/args shape.
 * `readQueryKey` treats any three-element key as a prefixed key, so appending the scope as a
 * separate array item breaks tRPC's request path and input lookup.
 */
export function scopeWebhookTriggerQueryKey<TKey extends readonly unknown[]>(
  queryKey: TKey,
  scope: WebhookTriggerViewerScope
): TKey {
  const args = getQueryArgs(queryKey);
  if (args === null) {
    return [...queryKey, { webhookTriggerScope: scope }] as unknown as TKey;
  }
  return [...queryKey.slice(0, -1), { ...args, webhookTriggerScope: scope }] as unknown as TKey;
}

export function isWebhookTriggerListQueryKey(queryKey: readonly unknown[]): boolean {
  const path = queryKey[0];
  return (
    Array.isArray(path) && path.length === 2 && path[0] === 'webhookTriggers' && path[1] === 'list'
  );
}

export function shouldClearWebhookTriggerQuery(
  queryKey: readonly unknown[],
  keep?: WebhookTriggerViewerScope
): boolean {
  if (!isWebhookTriggerListQueryKey(queryKey)) return false;
  if (keep === undefined) return true;
  const scope = getQueryArgs(queryKey)?.webhookTriggerScope;
  if (typeof scope !== 'object' || scope === null) return true;
  const { viewerId, viewerSession, identityReset } = scope as Partial<WebhookTriggerViewerScope>;
  return !(
    viewerId === keep.viewerId &&
    viewerSession === keep.viewerSession &&
    identityReset === keep.identityReset
  );
}
