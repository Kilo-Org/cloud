import { afterEach, describe, expect, it, vi } from 'vitest';
import { scopeAudience } from '@kilocode/sts-contracts';
import workloads from '../../../../dev/local/auth/workloads.json';
import { LOCAL_E2E_AUDIENCE, LOCAL_E2E_SCOPES, localE2eScope } from './local-sts';

afterEach(() => {
  vi.doUnmock('../../../../dev/local/auth/workloads.json');
  vi.resetModules();
});

describe('local E2E scopes', () => {
  it('derives its scope list from the dev-stack grants in workloads.json', () => {
    expect(LOCAL_E2E_SCOPES).toEqual(
      workloads['dev-stack'].scopes.filter(scope => scopeAudience(scope) === LOCAL_E2E_AUDIENCE)
    );
  });

  it('resolves each route by action name', () => {
    expect(localE2eScope('GET', '/__e2e/inspect/allocation/abc')).toBe(
      'cloud-agent-e2e:allocation.inspect'
    );
    expect(localE2eScope('POST', '/__e2e/callbacks')).toBe('cloud-agent-e2e:callbacks.mint');
    expect(localE2eScope('GET', '/__e2e/callbacks/abc')).toBe('cloud-agent-e2e:callbacks.read');
    expect(localE2eScope('DELETE', '/__e2e/callbacks/abc')).toBe(
      'cloud-agent-e2e:callbacks.delete'
    );
    expect(localE2eScope('PUT', '/__e2e/callbacks/abc')).toBeNull();
  });

  it('follows reordered grants and fails closed for omitted actions', async () => {
    vi.resetModules();
    vi.doMock('../../../../dev/local/auth/workloads.json', () => ({
      default: {
        'dev-stack': {
          secrets: [],
          scopes: [
            'fake-llm:fixture.control',
            'cloud-agent-e2e:callbacks.delete',
            'cloud-agent-e2e:allocation.inspect',
          ],
        },
      },
    }));

    const mocked = await import('./local-sts');
    expect(mocked.LOCAL_E2E_SCOPES).toEqual([
      'cloud-agent-e2e:callbacks.delete',
      'cloud-agent-e2e:allocation.inspect',
    ]);
    expect(mocked.localE2eScope('GET', '/__e2e/inspect/allocation/abc')).toBe(
      'cloud-agent-e2e:allocation.inspect'
    );
    expect(mocked.localE2eScope('DELETE', '/__e2e/callbacks/abc')).toBe(
      'cloud-agent-e2e:callbacks.delete'
    );
    expect(mocked.localE2eScope('POST', '/__e2e/callbacks')).toBeNull();
    expect(mocked.localE2eScope('GET', '/__e2e/callbacks/abc')).toBeNull();
  });
});
