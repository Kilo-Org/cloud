import * as contracts from '@kilocode/session-ingest-contracts';
import * as worker from '@kilocode/worker-utils/control-plane-credential';
import { describe, expect, it } from 'vitest';
import * as shared from './control-plane-credential.js';

/** The alias `createControlPlaneCredential` mints for one sandbox and purpose. */
function alias(sandboxId: string, purpose = 'github'): string {
  return `kcp1.${Buffer.from(sandboxId).toString('base64url')}.${purpose}.${'a'.repeat(64)}`;
}

const credentials = [
  alias('sbx_test'),
  alias('sbx-stack-proxy-test:1.2'),
  alias('sbx_test', 'gitlab'),
  alias('sbx_test', 'kilo'),
  '',
  'kcp1',
  'kcp2.abc.github.' + 'a'.repeat(64),
  'kcp1..github.' + 'a'.repeat(64),
  `kcp1.${Buffer.from('sbx_test').toString('base64url')}.github.${'A'.repeat(64)}`,
  `kcp1.${Buffer.from('sbx_test').toString('base64url')}.github.${'a'.repeat(63)}`,
  `kcp1.${Buffer.from('sbx_test').toString('base64url')}.unknown.${'a'.repeat(64)}`,
  `kcp1.${Buffer.from('sbx_test').toString('base64url')}.github.${'a'.repeat(64)}.extra`,
  `kcp1.${Buffer.from('.').toString('base64url')}.github.${'a'.repeat(64)}`,
  alias('sbx_test').repeat(12),
];

describe('control-plane credential copies', () => {
  it('parses every shape the same way as the shared copy', () => {
    for (const credential of credentials)
      expect(worker.parseControlPlaneCredential(credential)).toEqual(
        shared.parseControlPlaneCredential(credential)
      );
    expect(worker.CONTROL_CREDENTIAL_PREFIX).toBe(shared.CONTROL_CREDENTIAL_PREFIX);
    expect(worker.MAX_CONTROL_CREDENTIAL_LENGTH).toBe(shared.MAX_CONTROL_CREDENTIAL_LENGTH);
  });

  it('accepts the sandbox-facing GitHub alias on both sides', () => {
    expect(shared.parseControlPlaneCredential(alias('sbx_test'))).toEqual({
      sandboxId: 'sbx_test',
      purpose: 'github',
    });
    expect(worker.parseControlPlaneCredential(alias('sbx_test'))).toEqual(
      shared.parseControlPlaneCredential(alias('sbx_test'))
    );
  });

  it('classifies sandbox ids the same way as the canonical contract and shared copy', () => {
    for (const sandboxId of [
      'sbx_test',
      'sbx-test:1.2',
      'sbx.test',
      '.',
      '..',
      'a b',
      '',
      'a'.repeat(257),
    ]) {
      const expected = contracts.isSafeSandboxId(sandboxId);
      expect(worker.isSafeSandboxId(sandboxId)).toBe(expected);
      expect(shared.isSafeSandboxId(sandboxId)).toBe(expected);
      expect(contracts.cloudAgentSandboxIdSchema.safeParse(sandboxId).success).toBe(expected);
    }
  });
});
