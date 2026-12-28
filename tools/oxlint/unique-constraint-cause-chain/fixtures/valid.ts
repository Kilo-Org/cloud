declare function getUniqueViolationConstraint(error: unknown): string | null;

const SLACK_UNIQUE_CONSTRAINT = 'UQ_platform_integrations_slack_platform_inst';

export function loopTraversal(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && typeof current === 'object' && current !== null; depth++) {
    if ('constraint' in current && current.constraint === SLACK_UNIQUE_CONSTRAINT) {
      return true;
    }
    current = 'cause' in current ? current.cause : null;
  }
  return false;
}

export function loopMessageTraversal(error: unknown): boolean {
  const localConstraint = 'UQ_platform_integrations_lin_platform_inst';
  let current: unknown = error;
  for (let depth = 0; depth < 5 && typeof current === 'object' && current !== null; depth++) {
    if (
      'message' in current &&
      typeof current.message === 'string' &&
      current.message.includes(localConstraint)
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

export function destructuredConstraintAlias(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const { cause } = error as { cause?: unknown };
  if (typeof cause !== 'object' || cause === null) return false;
  const { constraint } = cause as { constraint?: string };
  return constraint === 'UQ_platform_integrations_slack_platform_inst';
}

export function helperDelegation(error: unknown): boolean {
  return getUniqueViolationConstraint(error) === 'UQ_platform_integrations_slack_platform_inst';
}

export function nonConstraintProperties(error: { detail?: string; message?: string }): boolean {
  return (
    error.detail === 'UQ_platform_integrations_slack_platform_inst' &&
    typeof (error as { constraint?: unknown }).constraint === 'string' &&
    error.message?.includes('already connected') === true
  );
}

export function directCauseMemberChain(error: {
  cause?: { constraint?: string; message?: string };
}): boolean {
  return (
    error.cause?.constraint === 'UQ_platform_integrations_slack_platform_inst' ||
    (error.cause?.message ?? '').includes('UQ_platform_integrations_slack_platform_inst')
  );
}

export function wrappedCauseMemberChain(error: { cause?: { constraint?: string } }): boolean {
  const constraint = error.cause?.constraint ?? null;
  return constraint === 'UQ_platform_integrations_slack_platform_inst';
}
