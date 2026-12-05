import { z } from 'zod';
export { googleEmailIsAuthoritative } from '@kilocode/uts-contracts';

export const MAILBOX_OBSERVATION_WINDOW_MS = 10_000;

/**
 * The issuer a WorkOS proof records. WorkOS issues no OIDC token, so the value only labels the
 * proof's origin; every writer records this exact string.
 */
export const WORKOS_PROOF_ISSUER = 'https://api.workos.com';

const nonempty = z.string().min(1).max(512);
const observedAt = z.iso.datetime({ precision: 3 });
const sourceEnvironment = z.enum(['production', 'staging', 'development']).optional();
const receiptOrder = z
  .string()
  .regex(/^[1-9][0-9]{0,18}$/)
  .optional();

export const utsAuthMethodProofSchema = z
  .strictObject({
    provider: z.enum([
      'google',
      'github',
      'gitlab',
      'discord',
      'apple',
      'openai',
      'claude',
      'anaconda',
      'linkedin',
      'workos',
    ]),
    providerAccountId: z.string().min(1).max(1024),
    subject: nonempty,
    issuer: z.url({ protocol: /^https$/ }).max(512),
    clientId: nonempty,
    verifiedEmail: z.email().max(320).nullable(),
    googleHostedDomain: z.hostname().max(253).nullable().optional(),
    appleTeamId: nonempty.optional(),
    workosConnectionId: nonempty.optional(),
    workosOrganizationId: nonempty.optional(),
    observedAt,
    receiptOrder,
    sourceEnvironment,
    /** The sign-up admission this UTS observation was created for; absent on every later link. */
    admissionId: z.uuid().optional(),
  })
  .refine(
    value =>
      (value.provider === 'google') === (value.googleHostedDomain !== undefined) &&
      (value.provider === 'apple') === (value.appleTeamId !== undefined) &&
      (value.provider === 'workos') === (value.workosConnectionId !== undefined) &&
      (value.provider === 'workos') === (value.workosOrganizationId !== undefined) &&
      (value.provider !== 'workos' || value.verifiedEmail === null)
  );

export type UtsAuthMethodProof = z.infer<typeof utsAuthMethodProofSchema>;

// An accepted callback with invalid/missing facts must replace an older proof but must not
// look like an untouched legacy row to readers. The method key is the owning row in both cases.
export const utsAuthMethodObservationSchema = z.union([
  utsAuthMethodProofSchema,
  z.strictObject({ observedAt, receiptOrder, sourceEnvironment }),
]);
export type UtsAuthMethodObservation = z.infer<typeof utsAuthMethodObservationSchema>;
