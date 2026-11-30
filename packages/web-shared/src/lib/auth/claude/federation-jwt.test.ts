import { afterEach, beforeEach, expect, jest, test } from '@jest/globals';
import { generateKeyPairSync } from 'node:crypto';
import { jwtVerify } from 'jose';
import {
  installServerSecretRead,
  type ServerSecretRead,
} from '@kilocode/web-shared/lib/server-secret';
import { isClaudeFederationConfigured, signClaudeFederationJwt } from './federation-jwt';

const PRIVATE_KEY_NAME = 'CLAUDE_FEDERATION_PRIVATE_KEY';
const ISSUER = 'https://federation.example.test';
const SUBJECT = 'claude-federation-test';
const KEY_ID = 'test-key-id';
const AUDIENCE = 'https://claude.example.test/operator';
const jwtOptions = { audience: AUDIENCE, lifetimeSeconds: 300 };
const envKey = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const envPem = envKey.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const selectedKey = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const selectedPem = selectedKey.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
let priorRead: ServerSecretRead | undefined;

beforeEach(() => {
  priorRead = globalThis.__kilocodeServerSecretRead;
  globalThis.__kilocodeServerSecretRead = undefined;
  jest.replaceProperty(process, 'env', {
    ...process.env,
    CLAUDE_FEDERATION_ISSUER: ISSUER,
    CLAUDE_FEDERATION_SUBJECT: SUBJECT,
    CLAUDE_FEDERATION_KEY_ID: KEY_ID,
    [PRIVATE_KEY_NAME]: envPem.replaceAll('\n', '\\n'),
  });
});

afterEach(() => {
  globalThis.__kilocodeServerSecretRead = priorRead;
  jest.restoreAllMocks();
});

test('signs unchanged ES256 claims with the environment PEM and escaped newlines', async () => {
  await expect(isClaudeFederationConfigured()).resolves.toBe(true);
  const first = await signClaudeFederationJwt(jwtOptions);
  const second = await signClaudeFederationJwt(jwtOptions);
  const { payload, protectedHeader } = await jwtVerify(first, envKey.publicKey, {
    issuer: ISSUER,
    subject: SUBJECT,
    audience: AUDIENCE,
  });
  expect(protectedHeader).toEqual({ alg: 'ES256', typ: 'JWT', kid: KEY_ID });
  expect(payload).toMatchObject({
    aud: AUDIENCE,
    iat: expect.any(Number),
    jti: expect.any(String),
  });
  expect(payload.exp).toBe(Number(payload.iat) + jwtOptions.lifetimeSeconds);
  expect((await jwtVerify(second, envKey.publicKey)).payload.jti).not.toBe(payload.jti);
});

test('uses only the selected PEM and observes rotation without reloading the module', async () => {
  const rotatedKey = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const rotatedPem = rotatedKey.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const read = jest.fn<ServerSecretRead>().mockResolvedValue(selectedPem);
  installServerSecretRead(
    Object.assign(read, { fromSts: (name: string) => name === PRIVATE_KEY_NAME })
  );

  await expect(isClaudeFederationConfigured()).resolves.toBe(true);
  const before = await signClaudeFederationJwt(jwtOptions);
  await expect(jwtVerify(before, selectedKey.publicKey)).resolves.toBeDefined();
  await expect(jwtVerify(before, envKey.publicKey)).rejects.toMatchObject({
    code: 'ERR_JWS_SIGNATURE_VERIFICATION_FAILED',
  });

  read.mockResolvedValue(rotatedPem);
  const after = await signClaudeFederationJwt(jwtOptions);
  await expect(jwtVerify(after, rotatedKey.publicKey)).resolves.toBeDefined();
  await expect(jwtVerify(after, selectedKey.publicKey)).rejects.toMatchObject({
    code: 'ERR_JWS_SIGNATURE_VERIFICATION_FAILED',
  });
  expect(read.mock.calls).toEqual([
    [PRIVATE_KEY_NAME, ''],
    [PRIVATE_KEY_NAME, ''],
    [PRIVATE_KEY_NAME, ''],
  ]);
});

test.each([
  ['blank', 'Claude federation signing is not configured'],
  ['denied', 'Claude federation signing is not configured'],
  ['malformed', 'CLAUDE_FEDERATION_PRIVATE_KEY must be a P-256 key'],
  ['wrong curve', 'CLAUDE_FEDERATION_PRIVATE_KEY must be a P-256 key'],
])('fails closed for a %s selected key despite a working env signer', async (failure, message) => {
  await signClaudeFederationJwt(jwtOptions);
  const read = jest.fn<ServerSecretRead>();
  if (failure === 'denied') {
    read.mockRejectedValue(new Error('private provider diagnostics'));
  } else if (failure === 'wrong curve') {
    const wrongCurve = generateKeyPairSync('ec', { namedCurve: 'P-384' });
    read.mockResolvedValue(
      wrongCurve.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    );
  } else {
    read.mockResolvedValue(failure === 'blank' ? ' \t ' : 'private malformed key fixture');
  }
  installServerSecretRead(
    Object.assign(read, { fromSts: (name: string) => name === PRIVATE_KEY_NAME })
  );

  await expect(isClaudeFederationConfigured()).resolves.toBe(false);
  const signing = signClaudeFederationJwt(jwtOptions);
  await expect(signing).rejects.toMatchObject({ name: 'ClaudeFederationConfigError', message });
  await expect(signing).rejects.not.toHaveProperty('cause');
  expect(read).toHaveBeenCalledWith(PRIVATE_KEY_NAME, '');
});
