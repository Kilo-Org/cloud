import { CORPORATE_EMAIL_DOMAINS } from '@kilocode/web-shared/lib/auth/constants';

export function isAllowedSalesDemoEmail(email: string): boolean {
  const lower = email.toLowerCase();
  return CORPORATE_EMAIL_DOMAINS.some(domain => lower.endsWith(`@${domain}`));
}
