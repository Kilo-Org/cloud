import { z } from 'zod';

/**
 * `authorization_unavailable` and `authorization_secret_unreadable` both mean the secret
 * that unseals the runtime authorization could not be read. Only the first is retryable;
 * the second is a denial, a refused grant, a missing value, or an unclassified error.
 */
export const registrationRejectionReasonSchema = z.enum([
  'invalid_input',
  'intent_mismatch',
  'credential_upgrade_required',
  'builder_validation_failed',
  'builder_configuration_failed',
  'authorization_already_installed',
  'authorization_unavailable',
  'authorization_secret_unreadable',
  'authorization_invalid',
  'authorization_revoked',
  'unknown',
]);

export type RegistrationRejectionReason = z.infer<typeof registrationRejectionReasonSchema>;
