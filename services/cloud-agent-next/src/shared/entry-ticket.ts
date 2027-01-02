import { z } from 'zod';

export const previewCredentialSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('access_token'),
      sid: z.string().min(1),
      issuedAt: z.number().int().positive(),
      kid: z.string().min(1),
      exp: z.number().int().positive(),
      amr: z.array(z.string()).optional(),
      /** The Kilo organization the credential binds, when it binds one. */
      org: z.string().min(1).max(128).optional(),
      /** The WorkOS organization the credential signed through (`sso_org`). */
      sso_org: z.string().min(1).max(255).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('pat'),
      patId: z.string().min(1),
      exp: z.number().int().positive(),
      /** The WorkOS organization verified when this PAT was minted under SSO. */
      ssoOrg: z.string().min(1).max(255).optional(),
    })
    .strict(),
]);
export type PreviewCredential = z.infer<typeof previewCredentialSchema>;

/**
 * The claims an entry ticket carries. The parse keeps only the declared
 * fields, so declare a claim here before reading it.
 */
export const streamTicketPayloadSchema = z.object({
  type: z.literal('stream_ticket'),
  exp: z.number(),
  iat: z.number().int().positive().optional(),
  aud: z.string().optional(),
  purpose: z.enum(['stream', 'preview']).optional(),
  userId: z.string().optional(),
  kiloSessionId: z.string().optional(),
  cloudAgentSessionId: z.string().optional(),
  sessionId: z.string().optional(),
  worktreeId: z.string().optional(),
  organizationId: z.string().optional(),
  port: z.number().optional(),
  nonce: z.string().optional(),
  utsGrantId: z.uuid().optional(),
  utsGrantIssuedAt: z.number().int().positive().optional(),
  utsGrantExpiresAt: z.number().int().positive().optional(),
  utsGrantKid: z.string().min(1).optional(),
  allocationGeneration: z.string().optional(),
  credential: previewCredentialSchema.optional(),
});

export type StreamTicketPayload = z.infer<typeof streamTicketPayloadSchema>;
