import { z } from 'zod';

/**
 * Recipient rules for an organization's minimum-balance alert. This is the
 * only declaration of the recipient bounds: the web settings router and the
 * mobile form both validate against these schemas.
 */
export const MINIMUM_BALANCE_ALERT_EMAIL_MAX_LENGTH = 254;
export const MINIMUM_BALANCE_ALERT_MAX_RECIPIENTS = 50;

export const minimumBalanceAlertEmailSchema = z
  .string()
  .max(MINIMUM_BALANCE_ALERT_EMAIL_MAX_LENGTH)
  .email();

export const minimumBalanceAlertEmailsSchema = z
  .array(minimumBalanceAlertEmailSchema)
  .max(MINIMUM_BALANCE_ALERT_MAX_RECIPIENTS);
