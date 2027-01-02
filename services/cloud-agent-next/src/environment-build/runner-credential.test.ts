import { randomBytes } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  createSignedCredentialCodec,
  mintSandboxLaunchCredential,
  parseSandboxLaunchBearer,
  verifySandboxLaunchCredential,
} from '../sandbox-control/credential.js';
import {
  mintRunnerCredential,
  parseRunnerBearer,
  verifyRunnerCredential,
  type RunnerCredentialClaims,
} from './runner-credential.js';

const signingInput = randomBytes(32).toString('hex');
const otherSigningInput = randomBytes(32).toString('hex');
const material = 'a'.repeat(64);
const claims: RunnerCredentialClaims = {
  environmentId: '00000000-0000-4000-8000-000000000001',
  buildId: '00000000-0000-4000-8000-000000000002',
  allocationId: '00000000-0000-4000-8000-000000000003',
  credential: material,
};

describe('runner envelope codec', () => {
  it('round-trips HS384 envelopes without iat and strips envelope claims', () => {
    const signed = mintRunnerCredential(claims, signingInput);
    const header = jwt.decode(signed, { complete: true })?.header;
    expect(header?.alg).toBe('HS384');
    expect(jwt.decode(signed)).toMatchObject({
      type: 'environment_build_runner',
      aud: 'cloud-agent-environment-build-runner',
    });
    expect(jwt.decode(signed)).not.toHaveProperty('iat');
    expect(verifyRunnerCredential(signed, signingInput)).toEqual(claims);
  });

  it('verifies HS256 envelopes for compatibility', () => {
    const signed = jwt.sign(
      {
        ...claims,
        type: 'environment_build_runner',
        aud: 'cloud-agent-environment-build-runner',
      },
      signingInput,
      { algorithm: 'HS256', noTimestamp: true }
    );
    expect(verifyRunnerCredential(signed, signingInput)).toEqual(claims);
  });

  it('rejects wrong algorithm and signing input, extra claims, oversized envelopes, and malformed envelopes', () => {
    const payload = {
      ...claims,
      type: 'environment_build_runner',
      aud: 'cloud-agent-environment-build-runner',
    };
    const hs512 = jwt.sign(payload, signingInput, { algorithm: 'HS512', noTimestamp: true });
    expect(verifyRunnerCredential(hs512, signingInput)).toBeNull();
    expect(
      verifyRunnerCredential(mintRunnerCredential(claims, signingInput), otherSigningInput)
    ).toBeNull();
    const extra = jwt.sign({ ...payload, extra: true }, signingInput, {
      algorithm: 'HS384',
      noTimestamp: true,
    });
    expect(verifyRunnerCredential(extra, signingInput)).toBeNull();
    expect(verifyRunnerCredential('x'.repeat(2049), signingInput)).toBeNull();
    expect(verifyRunnerCredential('not-a-jwt', signingInput)).toBeNull();
  });

  it('isolates runner and launch envelopes across audiences', () => {
    const runnerEnvelope = mintRunnerCredential(claims, signingInput);
    const launchEnvelope = mintSandboxLaunchCredential(
      {
        sandboxId: '00000000-0000-4000-8000-000000000004',
        allocationId: claims.allocationId,
        credential: material,
      },
      signingInput
    );
    expect(verifySandboxLaunchCredential(runnerEnvelope, signingInput)).toBeNull();
    expect(verifyRunnerCredential(launchEnvelope, signingInput)).toBeNull();
    const parsedLaunch = verifySandboxLaunchCredential(launchEnvelope, signingInput);
    expect(parsedLaunch).toMatchObject({
      type: 'control_wrapper_launch',
      aud: 'cloud-agent-control-wrapper-launch',
    });
  });

  it('parses strict bearer headers at the 2048-char boundary', () => {
    const exact = 'b'.repeat(2048);
    expect(parseRunnerBearer(`Bearer ${exact}`)).toBe(exact);
    expect(parseRunnerBearer(`Bearer ${'b'.repeat(2049)}`)).toBeNull();
    expect(parseRunnerBearer(`Bearer ${exact}x`)).toBeNull();
    expect(parseSandboxLaunchBearer(`Bearer ${exact}`)).toBe(exact);
    expect(parseSandboxLaunchBearer(`Bearer ${'b'.repeat(2049)}`)).toBeNull();
    expect(parseRunnerBearer('bearer header')).toBeNull();
    expect(parseRunnerBearer('Bearer')).toBeNull();
    expect(parseRunnerBearer(null)).toBeNull();
  });

  it('honors a custom maxChars bound in createSignedCredentialCodec', () => {
    const schema = z
      .object({
        type: z.literal('custom'),
        aud: z.literal('custom-audience'),
        credential: z.string(),
      })
      .strict();
    const codec = createSignedCredentialCodec(schema, 'custom', 'custom-audience', 512);
    expect(codec.parseBearer(`Bearer ${'b'.repeat(512)}`)).toBe('b'.repeat(512));
    expect(codec.parseBearer(`Bearer ${'b'.repeat(513)}`)).toBeNull();
    const signed = codec.mint({ credential: 'abc' }, signingInput);
    expect(signed.length).toBeLessThanOrEqual(512);
    expect(codec.verify(signed, signingInput)).toMatchObject({ credential: 'abc' });
    expect(codec.verify(mintRunnerCredential(claims, signingInput), signingInput)).toBeNull();
  });

  it('rejects runner envelopes with malformed UUID identifiers', () => {
    for (const field of ['environmentId', 'buildId', 'allocationId'] as const) {
      for (const value of ['', 'not-a-uuid', claims[field].slice(0, -1)]) {
        const malformed = { ...claims, [field]: value };
        const signed = jwt.sign(
          {
            ...malformed,
            type: 'environment_build_runner',
            aud: 'cloud-agent-environment-build-runner',
          },
          signingInput,
          { algorithm: 'HS384', noTimestamp: true }
        );
        expect(verifyRunnerCredential(signed, signingInput)).toBeNull();
        expect(() => mintRunnerCredential(malformed, signingInput)).toThrow();
      }
    }
  });

  it('rejects runner envelopes with malformed hex credentials', () => {
    for (const credential of [
      'a'.repeat(63),
      'a'.repeat(65),
      'A'.repeat(64),
      'g'.repeat(64),
      '',
      `${material}\n`,
    ]) {
      const malformed = { ...claims, credential };
      const signed = jwt.sign(
        {
          ...malformed,
          type: 'environment_build_runner',
          aud: 'cloud-agent-environment-build-runner',
        },
        signingInput,
        { algorithm: 'HS384', noTimestamp: true }
      );
      expect(verifyRunnerCredential(signed, signingInput)).toBeNull();
      expect(() => mintRunnerCredential(malformed, signingInput)).toThrow();
    }
  });

  it('rejects launch envelopes with malformed allocation IDs and credentials', () => {
    const validLaunch = {
      sandboxId: '00000000-0000-4000-8000-000000000004',
      allocationId: claims.allocationId,
      credential: material,
    };
    for (const allocationId of ['', 'not-a-uuid', claims.allocationId.slice(0, -1)]) {
      const malformed = { ...validLaunch, allocationId };
      const signed = jwt.sign(
        {
          ...malformed,
          type: 'control_wrapper_launch',
          aud: 'cloud-agent-control-wrapper-launch',
        },
        signingInput,
        { algorithm: 'HS384', noTimestamp: true }
      );
      expect(verifySandboxLaunchCredential(signed, signingInput)).toBeNull();
      expect(() => mintSandboxLaunchCredential(malformed, signingInput)).toThrow();
    }
    for (const credential of [
      'a'.repeat(63),
      'a'.repeat(65),
      'A'.repeat(64),
      'g'.repeat(64),
      '',
      `${material}\n`,
    ]) {
      const malformed = { ...validLaunch, credential };
      const signed = jwt.sign(
        {
          ...malformed,
          type: 'control_wrapper_launch',
          aud: 'cloud-agent-control-wrapper-launch',
        },
        signingInput,
        { algorithm: 'HS384', noTimestamp: true }
      );
      expect(verifySandboxLaunchCredential(signed, signingInput)).toBeNull();
      expect(() => mintSandboxLaunchCredential(malformed, signingInput)).toThrow();
    }
  });
});
