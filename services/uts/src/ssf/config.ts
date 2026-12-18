import { z } from 'zod';
import { signInProvider } from '../db/schema';
import { isAllowedOidcHttpsUrl } from '../oidc-exchange/ssrf-jwks';

/**
 * The trusted SSF transmitters (`SSF_TRANSMITTERS`): a JSON array of
 * `{ issuer, provider, workosConnectionId? }`. `issuer` is the transmitter's public HTTPS issuer,
 * whose `/.well-known/ssf-configuration` names the key set its SETs are signed with; `provider` is
 * the UTS sign-in provider whose accounts it speaks for, so a transmitter reaches only the accounts
 * that sign in through it. A `workos` transmitter is one organization's IdP behind one WorkOS
 * connection, so it names that `workosConnectionId` and reaches only that connection's methods;
 * no other provider names one. Absent, empty or malformed keeps the receiver off: every SET is
 * refused before any key fetch.
 */
const MAX_TRANSMITTERS = 16;

/** The issuer as `decodeUnverifiedOidcIssuer` normalizes the SET's `iss`: no trailing slash. */
const IssuerSchema = z
  .string()
  .refine(value => isAllowedOidcHttpsUrl(value) !== null, 'a public https issuer')
  .transform(value => new URL(value).toString().replace(/\/+$/, ''));

const TransmitterSchema = z
  .strictObject({
    issuer: IssuerSchema,
    // `email` is UTS's own mailbox sign-in, which no external transmitter speaks for.
    provider: z.enum(signInProvider.enumValues).exclude(['email']),
    workosConnectionId: z.string().min(1).max(255).optional(),
  })
  .refine(
    transmitter =>
      (transmitter.provider === 'workos') === (transmitter.workosConnectionId !== undefined),
    'a workos transmitter names its workosConnectionId, and only a workos transmitter does'
  );

export type SsfTransmitter = z.infer<typeof TransmitterSchema>;

const TransmittersSchema = z
  .array(TransmitterSchema)
  .max(MAX_TRANSMITTERS)
  .refine(
    transmitters => new Set(transmitters.map(t => t.issuer)).size === transmitters.length,
    'each issuer once'
  );

export function ssfTransmitters(raw: string | undefined): readonly SsfTransmitter[] {
  if (raw === undefined || raw.trim() === '') return [];
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    console.error(JSON.stringify({ event: 'uts.ssf.misconfigured', problem: 'not_json' }));
    return [];
  }
  const parsed = TransmittersSchema.safeParse(json);
  if (!parsed.success) {
    console.error(
      JSON.stringify({
        event: 'uts.ssf.misconfigured',
        problems: parsed.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`),
      })
    );
    return [];
  }
  return parsed.data;
}
