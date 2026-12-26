import * as z from 'zod';

// RFC 5321 address maximum: longer addresses cannot receive invitations.
export const INVITE_EMAIL_MAX_LENGTH = 254;
export const INVITE_EMAIL_MAX_LENGTH_MESSAGE = 'Email address must be 254 characters or fewer';
export const InviteEmailSchema = z
  .email('Invalid email address')
  .max(INVITE_EMAIL_MAX_LENGTH, INVITE_EMAIL_MAX_LENGTH_MESSAGE);
