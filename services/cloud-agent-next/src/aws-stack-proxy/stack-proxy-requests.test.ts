import { describe, expect, it } from 'vitest';
import type { AwsStackProxyGrant } from '@kilocode/worker-utils/aws-stack-proxy';
import type { Env } from '../types.js';
import { answerStackProxyRequest } from './stack-proxy-requests.js';

describe('AWS stack proxy signing request', () => {
  it('answers a refusal when the signing handler throws', async () => {
    const grant: AwsStackProxyGrant = {
      address: '10.84.1.20',
      instanceId: 'i-0123456789abcdef0',
      sandboxId: 'sbx_test',
      allocationId: '11111111-1111-4111-8111-111111111111',
      allocationRef: 'aws-ec2/test',
      audit: false,
      interceptedHosts: [],
    };
    Object.defineProperty(grant, 'build', {
      get() {
        throw new Error('unexpected grant shape');
      },
    });
    const id = crypto.randomUUID();
    const reply = await answerStackProxyRequest({} as Env, grant, {
      type: 'git_sign',
      id,
      sandboxId: 'sbx_test',
      allocationId: '11111111-1111-4111-8111-111111111111',
      handle: 'handle-token',
      commit: { base64: 'dHJlZQ==' },
    });
    expect(reply).toEqual({ type: 'git_sign_result', id, result: { kind: 'deny', status: 503 } });
  });
});
