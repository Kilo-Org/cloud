export function isCouncilEntitledByClassification(
  e: { billingOrganization: { plan: string } | null; hasEntitlement: boolean } | null | undefined
): boolean {
  return e?.billingOrganization?.plan === 'enterprise' && e.hasEntitlement === true;
}
