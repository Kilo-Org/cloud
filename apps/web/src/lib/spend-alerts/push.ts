/**
 * Shared, client-and-server-safe push delivery semantics for spend-alert rules.
 */

/** The only rule field effective push depends on. */
export type SpendAlertPushRule = { pushEnabled: boolean };

/**
 * Whether a rule's push would actually be delivered to a viewer. Push is only
 * effective when the rule asks for push AND the viewer's own notification
 * category is on — the rule cannot override an individual's notification
 * settings. Pure, so both the web spend view and the server settings module
 * read the same rule.
 */
export function effectivePushFor(
  viewerCategoryEnabled: boolean,
  rule: SpendAlertPushRule
): boolean {
  return rule.pushEnabled && viewerCategoryEnabled;
}
