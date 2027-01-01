import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { billingConfigFromEnv, billingModeFor } from './billing-config';

afterEach(() => vi.restoreAllMocks());

function env(
  vars: Parameters<typeof billingConfigFromEnv>[0]
): Parameters<typeof billingConfigFromEnv>[0] {
  return vars;
}

describe('container billing configuration', () => {
  const pilot = randomUUID();
  it.each([
    ['', 'shadow', 'shadow'],
    [pilot, 'shadow', 'paid'],
    ['*', 'paid', 'paid'],
    [pilot + ', *', 'paid', 'paid'],
    ['*,', 'shadow', 'shadow'],
    ['*,bad', 'shadow', 'shadow'],
    [undefined, 'shadow', 'shadow'],
  ] as const)('applies one enrollment flag %s to both payer types', (flag, user, org) => {
    const config = billingConfigFromEnv({
      WORKER_ENV: 'production',
      CONTAINER_BILLING_SERVICES: 'cloud-agent-next,gastown',
      CONTAINER_BILLING_CLOUD_AGENT_ORG_IDS: flag,
      CONTAINER_BILLING_WARN_REMAINING_MICRODOLLARS: '10000000',
      CONTAINER_BILLING_USER_IDS: '*',
      CONTAINER_BILLING_ORG_IDS: '*',
    });
    for (const service of [
      'cloud-agent-next',
      'cloud-agent-next-sandbox-containers-code-review',
      'cloud-agent-next-build',
    ]) {
      expect(billingModeFor(config, service, { type: 'user', id: pilot })).toBe(user);
      expect(billingModeFor(config, service, { type: 'org', id: pilot })).toBe(org);
      expect(billingModeFor(config, service, { type: 'org', id: randomUUID() })).toBe(user);
    }
    for (const service of ['gastown', 'cloud-agent-nextother'])
      expect(billingModeFor(config, service, { type: 'user', id: pilot })).toBe('shadow');
  });
  it('requires the family switch even with global enrollment', () => {
    const config = billingConfigFromEnv({
      CONTAINER_BILLING_SERVICES: 'cloud-agent-next-build',
      CONTAINER_BILLING_CLOUD_AGENT_ORG_IDS: '*',
      CONTAINER_BILLING_WARN_REMAINING_MICRODOLLARS: '10000000',
    });
    expect(billingModeFor(config, 'cloud-agent-next-build', { type: 'user', id: 'user-1' })).toBe(
      'shadow'
    );
  });
  it('logs the effective configuration once per isolate without payer IDs', async () => {
    vi.resetModules();
    const { billingConfigFromEnv: parse } = await import('./billing-config');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const configuration = {
      CONTAINER_BILLING_SERVICES: 'cloud-agent-next',
      CONTAINER_BILLING_CLOUD_AGENT_ORG_IDS: pilot,
      CONTAINER_BILLING_WARN_REMAINING_MICRODOLLARS: '10000000',
    };
    parse(configuration);
    parse(configuration);
    expect(log).toHaveBeenCalledOnce();
    expect(JSON.parse(log.mock.calls[0][0])).toEqual({
      event: 'container_billing_configuration',
      enabled: true,
      services: ['cloud-agent-next'],
      cloudAgentUsersEnrolled: false,
      cloudAgentOrganizationsEnrolled: true,
      warnRemainingMicrodollars: 10_000_000,
    });
    expect(JSON.stringify(log.mock.calls)).not.toContain('private-');
    expect(error).not.toHaveBeenCalled();
  });

  it('reports the invalid field when the meter falls back to shadow', async () => {
    vi.resetModules();
    const { billingConfigFromEnv: parse } = await import('./billing-config');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const config = parse({
      CONTAINER_BILLING_SERVICES: 'cloud-agent-next',
      CONTAINER_BILLING_CLOUD_AGENT_ORG_IDS: '',
      CONTAINER_BILLING_WARN_REMAINING_MICRODOLLARS: 'invalid-private-value',
    });
    expect(
      billingModeFor(config, 'cloud-agent-next-sandbox', { type: 'user', id: 'private-user-id' })
    ).toBe('shadow');
    expect(error).toHaveBeenCalledOnce();
    expect(JSON.parse(error.mock.calls[0][0])).toMatchObject({
      event: 'container_billing_configuration_invalid',
      invalidFields: ['CONTAINER_BILLING_WARN_REMAINING_MICRODOLLARS'],
      configEnabled: false,
    });
    expect(JSON.stringify(error.mock.calls)).not.toContain('private-');
  });

  it('fails closed without an eligible payer or with a malformed list', () => {
    const noPayerConfig = billingConfigFromEnv(
      env({
        CONTAINER_BILLING_SERVICES: 'gastown',
        CONTAINER_BILLING_USER_IDS: '',
        CONTAINER_BILLING_ORG_IDS: '',
        CONTAINER_BILLING_WARN_REMAINING_MICRODOLLARS: '10000000',
      })
    );
    expect(noPayerConfig.enabled).toBe(false);

    const malformedConfig = billingConfigFromEnv(
      env({
        CONTAINER_BILLING_SERVICES: 'gastown',
        CONTAINER_BILLING_USER_IDS: 'user-1,',
        CONTAINER_BILLING_ORG_IDS: '',
        CONTAINER_BILLING_WARN_REMAINING_MICRODOLLARS: '10000000',
      })
    );
    expect(malformedConfig.enabled).toBe(false);
  });

  it('requires both service and payer allowlists for paid intervals', () => {
    const config = billingConfigFromEnv(
      env({
        CONTAINER_BILLING_SERVICES: 'gastown',
        CONTAINER_BILLING_USER_IDS: 'user-1',
        CONTAINER_BILLING_ORG_IDS: 'org-1',
        CONTAINER_BILLING_WARN_REMAINING_MICRODOLLARS: '10000000',
      })
    );
    expect(billingModeFor(config, 'gastown', { type: 'user', id: 'user-1' })).toBe('paid');
    expect(billingModeFor(config, 'gastown', { type: 'org', id: 'org-1' })).toBe('paid');
    expect(billingModeFor(config, 'cloud-agent-next', { type: 'user', id: 'user-1' })).toBe(
      'shadow'
    );
  });

  it('parses valid explicit and empty Cloud Agent contract allowlists', () => {
    const exemptOrgId1 = randomUUID();
    const exemptOrgId2 = randomUUID();
    const config = billingConfigFromEnv(
      env({
        CONTAINER_BILLING_SERVICES: 'cloud-agent-next',
        CONTAINER_BILLING_CLOUD_AGENT_ORG_IDS: '',
        CONTAINER_BILLING_CLOUD_AGENT_EXEMPT_ORG_IDS: ` ${exemptOrgId1}, ${exemptOrgId2} `,
        CONTAINER_BILLING_WARN_REMAINING_MICRODOLLARS: '10000000',
      })
    );
    expect(config.cloudAgentConfigValid).toBe(true);
    expect([...config.cloudAgentExemptOrgIds]).toEqual([exemptOrgId1, exemptOrgId2]);

    const empty = billingConfigFromEnv(
      env({
        CONTAINER_BILLING_SERVICES: 'cloud-agent-next',
        CONTAINER_BILLING_CLOUD_AGENT_ORG_IDS: '',
        CONTAINER_BILLING_CLOUD_AGENT_EXEMPT_ORG_IDS: '',
        CONTAINER_BILLING_WARN_REMAINING_MICRODOLLARS: '10000000',
      })
    );
    expect(empty.cloudAgentConfigValid).toBe(true);
    expect(empty.cloudAgentExemptOrgIds.size).toBe(0);
  });

  it('requires UUIDs in organization allowlists', () => {
    const organizationId = randomUUID();
    const valid = billingConfigFromEnv(
      env({
        CONTAINER_BILLING_SERVICES: 'cloud-agent-next',
        CONTAINER_BILLING_CLOUD_AGENT_ORG_IDS: '',
        CONTAINER_BILLING_CLOUD_AGENT_EXEMPT_ORG_IDS: organizationId.toUpperCase(),
        CONTAINER_BILLING_WARN_REMAINING_MICRODOLLARS: '10000000',
      })
    );
    expect(valid.cloudAgentConfigValid).toBe(true);
    expect(valid.cloudAgentExemptOrgIds.has(organizationId)).toBe(true);

    const invalidExempt = billingConfigFromEnv(
      env({
        CONTAINER_BILLING_SERVICES: 'cloud-agent-next',
        CONTAINER_BILLING_CLOUD_AGENT_ORG_IDS: '',
        CONTAINER_BILLING_CLOUD_AGENT_EXEMPT_ORG_IDS: 'acme-team',
        CONTAINER_BILLING_WARN_REMAINING_MICRODOLLARS: '10000000',
      })
    );
    expect(invalidExempt.cloudAgentConfigValid).toBe(false);
    expect(invalidExempt.cloudAgentExemptOrgIds.size).toBe(0);
  });

  it('treats an explicitly empty service list as valid disabled configuration', async () => {
    vi.resetModules();
    const { billingConfigFromEnv: parse } = await import('./billing-config');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const config = parse({
      CONTAINER_BILLING_SERVICES: '',
      CONTAINER_BILLING_USER_IDS: '',
      CONTAINER_BILLING_ORG_IDS: '',
      CONTAINER_BILLING_CLOUD_AGENT_ORG_IDS: '',
      CONTAINER_BILLING_WARN_REMAINING_MICRODOLLARS: '10000000',
    });
    expect(config.services.size).toBe(0);
    expect(config.cloudAgentConfigValid).toBe(true);
    expect(config.enabled).toBe(false);
    expect(error).not.toHaveBeenCalled();
    expect(JSON.parse(log.mock.calls[0][0])).toMatchObject({ services: [] });
  });

  it('rejects missing or malformed service configuration', async () => {
    vi.resetModules();
    const { billingConfigFromEnv: parse } = await import('./billing-config');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    const missing = parse({
      CONTAINER_BILLING_CLOUD_AGENT_ORG_IDS: '',
      CONTAINER_BILLING_WARN_REMAINING_MICRODOLLARS: '10000000',
    });
    expect(missing.services.size).toBe(0);
    expect(missing.cloudAgentConfigValid).toBe(false);
    expect(JSON.parse(error.mock.calls[0][0])).toMatchObject({
      event: 'container_billing_configuration_invalid',
      invalidFields: ['CONTAINER_BILLING_SERVICES'],
    });

    vi.resetModules();
    const { billingConfigFromEnv: parseMalformed } = await import('./billing-config');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const malformedError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const malformed = parseMalformed({
      CONTAINER_BILLING_SERVICES: 'cloud-agent-next,',
      CONTAINER_BILLING_CLOUD_AGENT_ORG_IDS: '',
      CONTAINER_BILLING_WARN_REMAINING_MICRODOLLARS: '10000000',
    });
    expect(malformed.services.size).toBe(0);
    expect(malformed.cloudAgentConfigValid).toBe(false);
    expect(JSON.parse(malformedError.mock.calls[0][0])).toMatchObject({
      event: 'container_billing_configuration_invalid',
      invalidFields: ['CONTAINER_BILLING_SERVICES'],
    });
  });

  it('rejects wildcard and malformed entries in the exemption allowlist', async () => {
    vi.resetModules();
    const { billingConfigFromEnv: parse } = await import('./billing-config');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const wildcard = parse({
      CONTAINER_BILLING_SERVICES: 'cloud-agent-next',
      CONTAINER_BILLING_CLOUD_AGENT_ORG_IDS: '',
      CONTAINER_BILLING_CLOUD_AGENT_EXEMPT_ORG_IDS: '*',
      CONTAINER_BILLING_WARN_REMAINING_MICRODOLLARS: '10000000',
    });
    expect(wildcard.cloudAgentConfigValid).toBe(false);
    expect(wildcard.cloudAgentExemptOrgIds.size).toBe(0);
    expect(JSON.parse(error.mock.calls[0][0])).toMatchObject({
      invalidFields: ['CONTAINER_BILLING_CLOUD_AGENT_EXEMPT_ORG_IDS'],
    });

    vi.resetModules();
    const { billingConfigFromEnv: parseMalformed } = await import('./billing-config');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const malformedError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const malformed = parseMalformed({
      CONTAINER_BILLING_SERVICES: 'cloud-agent-next',
      CONTAINER_BILLING_CLOUD_AGENT_ORG_IDS: '',
      CONTAINER_BILLING_CLOUD_AGENT_EXEMPT_ORG_IDS: 'org-1,',
      CONTAINER_BILLING_WARN_REMAINING_MICRODOLLARS: '10000000',
    });
    expect(malformed.cloudAgentConfigValid).toBe(false);
    expect(malformed.cloudAgentExemptOrgIds.size).toBe(0);
    expect(JSON.parse(malformedError.mock.calls[0][0])).toMatchObject({
      invalidFields: ['CONTAINER_BILLING_CLOUD_AGENT_EXEMPT_ORG_IDS'],
    });
  });
});
