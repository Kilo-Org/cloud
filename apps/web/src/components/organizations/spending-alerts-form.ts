export function isValidEmail(email: string): boolean {
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  return emailRegex.test(email.trim());
}

export function resolveNotificationEmails(emails: string[], pendingEmail: string): string[] | null {
  const trimmedEmail = pendingEmail.trim();

  if (!trimmedEmail) return emails;
  if (!isValidEmail(trimmedEmail)) return null;
  if (emails.includes(trimmedEmail)) return emails;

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
