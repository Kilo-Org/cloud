import { IMPORTED_ORG_SLUG_CONSTRAINT } from './schema';

declare function getPostgresErrorCode(error: unknown): string | null;
declare function isUniqueViolation(error: unknown): boolean;

type DbError = { constraint?: string; message?: string };

const LOCAL_UNIQUE_CONSTRAINT = 'UQ_platform_integrations_local_platform_inst';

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

export function sqlStatePlusConstraint(error: DbError): boolean {
  return (
    isUniqueViolation(error) && error.constraint === 'UQ_platform_integrations_linear_platform_inst' // reported
  );
}

export function sqlStatePlusMessage(error: { message?: string }): boolean {
  return (
    getPostgresErrorCode(error) === '23505' &&
    error.message?.includes('UQ_platform_integrations_slack_platform_inst') === true // reported
  );
}

export function causeReadDoesNotExempt(error: DbError & { cause?: unknown }): boolean {
  console.log(error.cause);
  return error.constraint === 'UQ_platform_integrations_slack_platform_inst'; // reported
}

export function destructuredConstraint(error: DbError): boolean {
  const { constraint } = error;
  return constraint === 'UQ_platform_integrations_linear_platform_inst'; // reported
}

export function messageLocalConstant(error: { message?: string }): boolean {
  return error.message?.includes(LOCAL_UNIQUE_CONSTRAINT) ?? false; // reported
}

export function messageImportedConstant(error: { message?: string }): boolean {
  return error.message?.includes(IMPORTED_ORG_SLUG_CONSTRAINT) ?? false; // reported
}

export function messageTemplate(error: { message?: string }): boolean {
  return error.message?.includes(`UQ_platform_integrations_${'local'}`) ?? false; // reported
}

export function wrappedOrConstraint(error: DbError): boolean {
  const constraint = error?.constraint ?? null;
  return constraint === 'UQ_platform_integrations_linear_platform_inst'; // reported
}

export function wrappedLogicalOrConstraint(error: DbError): boolean {
  const constraint = error.constraint || null;
  return constraint === 'UQ_platform_integrations_linear_platform_inst'; // reported
}

export function wrappedConditionalConstraint(error: DbError, flag: boolean): boolean {
  const constraint = flag ? error.constraint : null;
  return constraint === 'UQ_platform_integrations_linear_platform_inst'; // reported
}

export function wrappedMessageCall(error: { message?: string }): boolean {
  return (error.message ?? '').includes('UQ_platform_integrations_'); // reported
}

export function logicalOrMessageCall(error: { message?: string }): boolean {
  return (error.message || '').includes('UQ_platform_integrations_'); // reported
}

export function conditionalMessageCall(error: { message?: string }, flag: boolean): boolean {
  return (flag ? error.message : '').includes('UQ_platform_integrations_'); // reported
}

export function wrappedMessageEquality(error: { message?: string }): boolean {
  const message = error.message ?? '';
  return message === 'duplicate key UQ_platform_integrations_'; // reported
}
