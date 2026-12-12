import { z } from 'zod';

export const registrationRejectionReasonSchema = z.enum([
  'invalid_input',
  'intent_mismatch',
  'credential_upgrade_required',
  'builder_validation_failed',
  'builder_configuration_failed',
  'authorization_already_installed',
  'authorization_unavailable',
  'authorization_invalid',
  'authorization_revoked',
  'unknown',
]);

export type RegistrationRejectionReason = z.infer<typeof registrationRejectionReasonSchema>;
