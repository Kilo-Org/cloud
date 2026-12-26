type DbError = { constraint?: string; message?: string };

export function directConstraint(error: DbError): boolean {
  return error.constraint === 'UQ_platform_integrations_linear_platform_inst'; // reported
}

export function reversedConstraint(error: DbError): boolean {
  return 'UQ_platform_integrations_slack_platform_inst' === error.constraint; // reported
}

export function optionalConstraint(error?: DbError): boolean {
  return error?.constraint !== 'UQ_platform_integrations_slack_platform_inst'; // reported
}

export function computedConstraint(error: DbError): boolean {
  return error['constraint'] === 'UQ_platform_integrations_slack_platform_inst'; // reported
}

export function messageIncludes(error: { message?: string }): boolean {
  return error.message?.includes('UQ_platform_integrations_') ?? false; // reported
}

export function messageStartsWith(error: { message: string }): boolean {
  return error.message.startsWith('UQ_platform_integrations_'); // reported
}

export function messageEquality(error: { message?: string }): boolean {
  return error.message === 'duplicate key UQ_platform_integrations_'; // reported
}

export function messageRegex(error: { message: string }): boolean {
  return /UQ_platform_integrations_/.test(error.message); // reported
}
