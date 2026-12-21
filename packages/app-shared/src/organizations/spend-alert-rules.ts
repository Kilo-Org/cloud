import { z } from 'zod';

/**
 * The spend-alert rule kinds, in the order the settings surfaces render them.
 * This is the only declaration of the vocabulary: dispatch validation, the web
 * router/settings/UI, and Drizzle column typing all derive from it.
 */
export const SPEND_ALERT_RULE_KINDS = ['threshold', 'anomaly'] as const;
export type SpendAlertRuleKind = (typeof SPEND_ALERT_RULE_KINDS)[number];
export const spendAlertRuleKindSchema = z.enum(SPEND_ALERT_RULE_KINDS);
