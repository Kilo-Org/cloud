// Zero-import leaf module so both client components and server modules can use it.
function stripeDashboardPrefix(): string {
  return process.env.NODE_ENV === 'development' ? 'test/' : '';
}

function stripeDashboardUrl(path: string): string {
  return `https://dashboard.stripe.com/${stripeDashboardPrefix()}${path}`;
}

export function stripeCustomerDashboardUrl(stripeCustomerId: string): string {
  return stripeDashboardUrl(`customers/${encodeURIComponent(stripeCustomerId)}`);
}

export function stripePaymentDashboardUrl(stripePaymentId: string): string {
  return stripeDashboardUrl(`payments/${encodeURIComponent(stripePaymentId)}`);
}

export function stripeDisputeDashboardUrl(stripeDisputeId: string): string {
  return stripeDashboardUrl(`disputes/${encodeURIComponent(stripeDisputeId)}`);
}

export function stripeSubscriptionDashboardUrl(stripeSubscriptionId: string): string {
  return stripeDashboardUrl(`subscriptions/${encodeURIComponent(stripeSubscriptionId)}`);
}

export function stripeSubscriptionScheduleDashboardUrl(stripeScheduleId: string): string {
  return stripeDashboardUrl(`subscription_schedules/${encodeURIComponent(stripeScheduleId)}`);
}

export function stripeFingerprintSearchDashboardUrl(fingerprint: string): string {
  return stripeDashboardUrl(`search?query=${encodeURIComponent(`fingerprint:${fingerprint}`)}`);
}
