import { z } from 'zod';
import {
  CREDENTIAL_HEX_SCHEMA,
  createSignedCredentialCodec,
} from '../sandbox-control/credential.js';

/**
 * The build-specific launch credential (plan: "Bind its launch credential and
 * every result to environment, build, allocation, and connection identities").
 * It reuses the wrapper launch signing primitive (HS384 signing, verifying
 * HS384 or HS256, using the Worker signing material, a random 32-byte value
 * whose hash the coordinator stores) with a distinct audience and purpose, so a
 * session credential can never act as a builder and a builder credential can
 * never reach a Sandbox DO.
 */

const RUNNER_AUDIENCE = 'cloud-agent-environment-build-runner';

const runnerCredentialSchema = z
  .object({
    type: z.literal('environment_build_runner'),
    aud: z.literal(RUNNER_AUDIENCE),
    environmentId: z.uuid(),
    buildId: z.uuid(),
    allocationId: z.uuid(),
    credential: CREDENTIAL_HEX_SCHEMA,
  })
  .strict();

export type RunnerCredentialClaims = Omit<z.infer<typeof runnerCredentialSchema>, 'type' | 'aud'>;

const runnerCredentialCodec = createSignedCredentialCodec(
  runnerCredentialSchema,
  'environment_build_runner',
  RUNNER_AUDIENCE
);

export const mintRunnerCredential = runnerCredentialCodec.mint;
export const parseRunnerBearer = runnerCredentialCodec.parseBearer;

export function verifyRunnerCredential(
  encoded: string,
  signingInput: string
): RunnerCredentialClaims | null {
  const parsed = runnerCredentialCodec.verify(encoded, signingInput);
  if (!parsed) return null;
  const { type: _type, aud: _aud, ...claims } = parsed;
  return claims;
}
