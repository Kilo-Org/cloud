/**
 * Push kinds this app has no product for. The shared schema no longer declares
 * them and the shared catalog no longer carries their copy, but a server that
 * has not stopped sending them still delivers them: a foreground banner would
 * be drawn from the server-supplied title and body, and its tap would resolve
 * no route. The foreground handler therefore suppresses their banner and the
 * history list drops the rows a build already recorded.
 *
 * Kept out of `notification-history` so the notification handler does not pull
 * the push catalogs in just to read this set.
 */
export const RETIRED_PUSH_TYPE_LIST: string[] = [
  'chat.message',
  'instance-lifecycle',
  'scheduled-action',
];

/** Whether a push or a recorded row belongs to a kind this app has retired. */
export function isRetiredPushType(pushType: string): boolean {
  return RETIRED_PUSH_TYPE_LIST.includes(pushType);
}
