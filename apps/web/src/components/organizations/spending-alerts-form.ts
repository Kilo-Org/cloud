import {
  MINIMUM_BALANCE_ALERT_MAX_RECIPIENTS,
  minimumBalanceAlertEmailSchema,
} from '@kilocode/app-shared/organizations';

export function isValidEmail(email: string): boolean {
  return minimumBalanceAlertEmailSchema.safeParse(email.trim()).success;
}

export function resolveNotificationEmails(emails: string[], pendingEmail: string): string[] | null {
  const trimmedEmail = pendingEmail.trim();

  if (!trimmedEmail) return emails;
  if (!isValidEmail(trimmedEmail)) return null;
  if (emails.includes(trimmedEmail)) return emails;
  if (emails.length >= MINIMUM_BALANCE_ALERT_MAX_RECIPIENTS) return null;

  return [...emails, trimmedEmail];
}

type SpendingAlertSettings =
  | {
      minimum_balance?: number;
      minimum_balance_alert_email?: string[] | null;
    }
  | undefined;

export function isSpendingAlertsEnabled(settings: SpendingAlertSettings): boolean {
  return (
    settings?.minimum_balance !== undefined &&
    (settings.minimum_balance_alert_email?.length ?? 0) > 0
  );
}

export function getSpendingAlertRecipientCount(settings: SpendingAlertSettings): number {
  if (settings?.minimum_balance === undefined) {
    return 0;
  }

  return settings.minimum_balance_alert_email?.length ?? 0;
}
