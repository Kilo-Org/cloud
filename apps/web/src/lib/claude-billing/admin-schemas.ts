import { z } from 'zod';

export const CLAUDE_USER_PROFILE_ID_RE = /^uprof_[A-Za-z0-9_-]+$/;
export const CLAUDE_CONNECTION_ID_RE = /^ocon_[A-Za-z0-9_-]+$/;

export const ClaudeBillingLookupIdentifierSchema = z
  .string()
  .trim()
  .min(1, 'Enter a Claude user_profile_id (uprof_...) or connection_id (ocon_...).')
  .max(200, 'Identifier is too long.')
  .refine(
    value => CLAUDE_USER_PROFILE_ID_RE.test(value) || CLAUDE_CONNECTION_ID_RE.test(value),
    'Enter a Claude user_profile_id (uprof_...) or connection_id (ocon_...).'
  );

export const ClaudeBillingUserProfileIdSchema = z
  .string()
  .min(1, 'Enter a Claude user_profile_id (uprof_...).')
  .max(200, 'Identifier is too long.')
  .regex(CLAUDE_USER_PROFILE_ID_RE, 'Enter a Claude user_profile_id (uprof_...).');
