declare function getUniqueViolationConstraint(error: unknown): string | null;
declare function getPostgresErrorCode(error: unknown): string | null;

export function loopTraversal(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && typeof current === 'object' && current !== null; depth++) {
    if (
      'constraint' in current &&
      current.constraint === 'UQ_platform_integrations_slack_platform_inst'
    ) {
      return true;
    }
    current = 'cause' in current ? current.cause : null;
  }
  return false;
}

export function recursiveTraversal(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  if (
    'constraint' in error &&
    error.constraint === 'UQ_platform_integrations_linear_platform_inst'
  ) {
    return true;
  }
  return 'cause' in error && recursiveTraversal(error.cause);
}

export function destructuredTraversal(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const { cause } = error as { cause?: unknown };
  if (typeof cause !== 'object' || cause === null) return false;
  const candidate = cause as { constraint?: string };
  if (candidate.constraint === 'UQ_platform_integrations_slack_platform_inst') return true;
  return destructuredTraversal(cause);
}

export function helperDelegation(error: { message?: string }): boolean {
  return (
    getUniqueViolationConstraint(error) === 'UQ_platform_integrations_slack_platform_inst' ||
    (getPostgresErrorCode(error) === '23505' &&
      error.message?.includes('UQ_platform_integrations_slack_platform_inst') === true)
  );
}

export function nonConstraintProperties(error: { detail?: string; message?: string }): boolean {
  return (
    error.detail === 'UQ_platform_integrations_slack_platform_inst' &&
    typeof (error as { constraint?: unknown }).constraint === 'string' &&
    error.message?.includes('already connected') === true
  );
}
