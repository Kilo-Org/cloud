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
  it.each([
    ['', '', 'shadow', 'shadow'],
    ['user-1', 'org-1', 'paid', 'paid'],
    ['*', '', 'paid', 'shadow'],
    ['', '*', 'shadow', 'paid'],
    ['*', '*', 'paid', 'paid'],
  ] as const)(
    'enrolls users=%s and organizations=%s independently',
    (users, orgs, userMode, orgMode) => {
      const config = billingConfigFromEnv(
        {
          CONTAINER_BILLING_SERVICES: 'cloud-agent-next',
          CONTAINER_BILLING_CLOUD_AGENT_ORG_IDS: orgs,
          CONTAINER_BILLING_WARN_REMAINING_MICRODOLLARS: '10000000',
        },
        users
      );
      expect(
        billingModeFor(config, 'cloud-agent-next-sandbox-containers-standard3', {
          type: 'user',
          id: 'user-1',
        })
      ).toBe(userMode);
      expect(
        billingModeFor(config, 'cloud-agent-next-sandbox-containers-standard3', {
          type: 'org',
          id: 'org-1',
        })
      ).toBe(orgMode);
      expect(billingModeFor(config, 'gastown', { type: 'user', id: 'user-1' })).toBe('shadow');
    }
  );

  it('uses the exact cloud-agent-next switch and leaves Gastown wildcard behavior unchanged', () => {
    const config = billingConfigFromEnv(
      {
        CONTAINER_BILLING_SERVICES: 'gastown,cloud-agent-next',
        CONTAINER_BILLING_USER_IDS: '*',
        CONTAINER_BILLING_ORG_IDS: '*',
        CONTAINER_BILLING_CLOUD_AGENT_ORG_IDS: '*',
        CONTAINER_BILLING_WARN_REMAINING_MICRODOLLARS: '10000000',
      },
      '*'
    );
    expect(
      billingModeFor(config, 'cloud-agent-next-sandbox-containers-standard3', {
        type: 'user',
        id: 'any-user',
      })
    ).toBe('paid');
    expect(
      billingModeFor(config, 'cloud-agent-next-sandbox-containers-standard4', {
        type: 'user',
        id: 'any-user',
      })
    ).toBe('paid');
    expect(billingModeFor(config, 'gastown', { type: 'user', id: 'any-user' })).toBe('shadow');
    expect(billingModeFor(config, 'gastown', { type: 'org', id: 'any-org' })).toBe('shadow');
  });

  it('logs the effective configuration once per isolate without payer IDs', async () => {
    vi.resetModules();
    const { billingConfigFromEnv: parse } = await import('./billing-config');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const configuration = {
      CONTAINER_BILLING_SERVICES: 'cloud-agent-next',
      CONTAINER_BILLING_CLOUD_AGENT_ORG_IDS: 'private-org-id',
      CONTAINER_BILLING_WARN_REMAINING_MICRODOLLARS: '10000000',
    };
    parse(configuration, 'private-user-id');
    parse(configuration, 'private-user-id');
    expect(log).toHaveBeenCalledOnce();
    expect(JSON.parse(log.mock.calls[0][0])).toEqual({
      event: 'container_billing_configuration',
      enabled: true,
      services: ['cloud-agent-next'],
      cloudAgentUsersEnrolled: true,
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
    const config = parse(
      {
        CONTAINER_BILLING_SERVICES: 'cloud-agent-next',
        CONTAINER_BILLING_CLOUD_AGENT_ORG_IDS: '',
        CONTAINER_BILLING_WARN_REMAINING_MICRODOLLARS: 'invalid-private-value',
      },
      'private-user-id'
    );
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

  it('allows a personal canary without enabling organization billing', () => {
    const config = billingConfigFromEnv(
      env({
        CONTAINER_BILLING_SERVICES: 'gastown',
        CONTAINER_BILLING_USER_IDS: 'user-1',
        CONTAINER_BILLING_ORG_IDS: '',
        CONTAINER_BILLING_WARN_REMAINING_MICRODOLLARS: '10000000',
      })
    );
    expect(config.enabled).toBe(true);
    expect(billingModeFor(config, 'gastown', { type: 'user', id: 'user-1' })).toBe('paid');
    expect(billingModeFor(config, 'gastown', { type: 'org', id: 'org-1' })).toBe('shadow');
  });

  it('reports the global flag without claiming malformed selected payers can be billed', async () => {
    vi.resetModules();
    const { billingConfigFromEnv: parse } = await import('./billing-config');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const config = parse(
      {
        CONTAINER_BILLING_SERVICES: 'cloud-agent-next',
        CONTAINER_BILLING_USER_IDS: 'private-gastown-user',
        CONTAINER_BILLING_ORG_IDS: '',
        CONTAINER_BILLING_CLOUD_AGENT_ORG_IDS: '',
        CONTAINER_BILLING_WARN_REMAINING_MICRODOLLARS: '10000000',
      },
      'private-user,'
    );
    expect(config.enabled).toBe(true);
    expect(
      billingModeFor(config, 'cloud-agent-next-sandbox', { type: 'user', id: 'private-user' })
    ).toBe('shadow');
    expect(JSON.parse(error.mock.calls[0][0])).toMatchObject({
      configEnabled: true,
      invalidFields: ['CONTAINER_BILLING_CLOUD_AGENT_USER_IDS'],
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

  it('uses Cloud Agent payer lists only for Cloud Agent service names', () => {
    const config = billingConfigFromEnv(
      env({
        CONTAINER_BILLING_SERVICES: 'gastown,cloud-agent-next',
        CONTAINER_BILLING_USER_IDS: 'gastown-user',
        CONTAINER_BILLING_ORG_IDS: '',
        CONTAINER_BILLING_CLOUD_AGENT_ORG_IDS: 'cloud-agent-org',
        CONTAINER_BILLING_WARN_REMAINING_MICRODOLLARS: '10000000',
      }),
      'cloud-agent-user'
    );

    expect(
      billingModeFor(config, 'cloud-agent-next-sandbox', { type: 'user', id: 'cloud-agent-user' })
    ).toBe('paid');
    expect(
      billingModeFor(config, 'cloud-agent-next-sandbox', { type: 'user', id: 'gastown-user' })
    ).toBe('shadow');
    expect(billingModeFor(config, 'gastown', { type: 'user', id: 'cloud-agent-user' })).toBe(
      'shadow'
    );
  });

  it('allows the Cloud Agent family token for current and future service classes only', () => {
    const config = billingConfigFromEnv(
      env({
        CONTAINER_BILLING_SERVICES: 'gastown,cloud-agent-next',
        CONTAINER_BILLING_USER_IDS: 'gastown-user',
        CONTAINER_BILLING_ORG_IDS: '',
        CONTAINER_BILLING_CLOUD_AGENT_ORG_IDS: '',
        CONTAINER_BILLING_WARN_REMAINING_MICRODOLLARS: '10000000',
      }),
      'cloud-agent-user'
    );

    expect(
      billingModeFor(config, 'cloud-agent-next-sandbox', { type: 'user', id: 'cloud-agent-user' })
    ).toBe('paid');
    expect(
      billingModeFor(config, 'cloud-agent-next-future-class', {
        type: 'user',
        id: 'cloud-agent-user',
      })
    ).toBe('paid');
    expect(
      billingModeFor(config, 'cloud-agent-next', { type: 'user', id: 'cloud-agent-user' })
    ).toBe('paid');
    expect(
      billingModeFor(config, 'cloud-agent-other-sandbox', {
        type: 'user',
        id: 'cloud-agent-user',
      })
    ).toBe('shadow');
  });

  it('requires the exact cloud-agent-next switch for individual Cloud Agent service names', () => {
    const config = billingConfigFromEnv(
      env({
        CONTAINER_BILLING_SERVICES: 'cloud-agent-next-sandbox',
        CONTAINER_BILLING_USER_IDS: '',
        CONTAINER_BILLING_ORG_IDS: '',
        CONTAINER_BILLING_CLOUD_AGENT_ORG_IDS: '',
        CONTAINER_BILLING_WARN_REMAINING_MICRODOLLARS: '10000000',
      }),
      'cloud-agent-user'
    );

    expect(config.services.has('cloud-agent-next')).toBe(false);
    expect(config.enabled).toBe(false);
    expect(
      billingModeFor(config, 'cloud-agent-next-sandbox', { type: 'user', id: 'cloud-agent-user' })
    ).toBe('shadow');
    expect(
      billingModeFor(config, 'cloud-agent-next-future-class', {
        type: 'user',
        id: 'cloud-agent-user',
      })
    ).toBe('shadow');
  });

  it('requires Cloud Agent service names as well as Cloud Agent payer lists', () => {
    const config = billingConfigFromEnv(
      env({
        CONTAINER_BILLING_SERVICES: 'gastown',
        CONTAINER_BILLING_USER_IDS: '',
        CONTAINER_BILLING_ORG_IDS: '',
        CONTAINER_BILLING_CLOUD_AGENT_ORG_IDS: '',
        CONTAINER_BILLING_WARN_REMAINING_MICRODOLLARS: '10000000',
      }),
      'cloud-agent-user'
    );
    expect(
      billingModeFor(config, 'cloud-agent-next-sandbox', { type: 'user', id: 'cloud-agent-user' })
    ).toBe('shadow');
  });

  it('fails Cloud Agent billing closed for empty or malformed Cloud Agent lists', () => {
    const empty = billingConfigFromEnv(
      env({
        CONTAINER_BILLING_SERVICES: 'gastown,cloud-agent-next',
        CONTAINER_BILLING_USER_IDS: 'gastown-user',
        CONTAINER_BILLING_ORG_IDS: '',
        CONTAINER_BILLING_CLOUD_AGENT_ORG_IDS: 'cloud-agent-org',
        CONTAINER_BILLING_WARN_REMAINING_MICRODOLLARS: '10000000',
      }),
      ''
    );
    expect(
      billingModeFor(empty, 'cloud-agent-next-sandbox', { type: 'user', id: 'gastown-user' })
    ).toBe('shadow');

    const malformed = billingConfigFromEnv(
      env({
        CONTAINER_BILLING_SERVICES: 'gastown,cloud-agent-next',
        CONTAINER_BILLING_USER_IDS: 'gastown-user',
        CONTAINER_BILLING_ORG_IDS: '',
        CONTAINER_BILLING_CLOUD_AGENT_ORG_IDS: '',
        CONTAINER_BILLING_WARN_REMAINING_MICRODOLLARS: '10000000',
      }),
      'cloud-agent-user,'
    );
    expect(
      billingModeFor(malformed, 'cloud-agent-next-sandbox', {
        type: 'user',
        id: 'cloud-agent-user',
      })
    ).toBe('shadow');
    expect(
      billingModeFor(malformed, 'cloud-agent-next-sandbox', {
        type: 'org',
        id: 'cloud-agent-org',
      })
    ).toBe('shadow');
  });

  it('parses valid explicit and empty Cloud Agent contract and shadow allowlists', () => {
    const exemptOrgId1 = randomUUID();
    const exemptOrgId2 = randomUUID();
    const shadowOrgId = randomUUID();
    const config = billingConfigFromEnv(
      env({
        CONTAINER_BILLING_SERVICES: 'cloud-agent-next',
        CONTAINER_BILLING_CLOUD_AGENT_ORG_IDS: '',
        CONTAINER_BILLING_CLOUD_AGENT_EXEMPT_ORG_IDS: ` ${exemptOrgId1}, ${exemptOrgId2} `,
        CONTAINER_BILLING_CLOUD_AGENT_SHADOW_USER_IDS: 'oauth/provider/user-1,user-2',
        CONTAINER_BILLING_CLOUD_AGENT_SHADOW_ORG_IDS: shadowOrgId,
        CONTAINER_BILLING_WARN_REMAINING_MICRODOLLARS: '10000000',
      }),
      ''
    );
    expect(config.cloudAgentConfigValid).toBe(true);
    expect([...config.cloudAgentExemptOrgIds]).toEqual([exemptOrgId1, exemptOrgId2]);
    expect([...config.cloudAgentShadowUserIds]).toEqual(['oauth/provider/user-1', 'user-2']);
    expect([...config.cloudAgentShadowOrgIds]).toEqual([shadowOrgId]);

    const empty = billingConfigFromEnv(
      env({
        CONTAINER_BILLING_SERVICES: 'cloud-agent-next',
        CONTAINER_BILLING_CLOUD_AGENT_ORG_IDS: '',
        CONTAINER_BILLING_CLOUD_AGENT_EXEMPT_ORG_IDS: '',
        CONTAINER_BILLING_CLOUD_AGENT_SHADOW_USER_IDS: '',
        CONTAINER_BILLING_CLOUD_AGENT_SHADOW_ORG_IDS: '',
        CONTAINER_BILLING_WARN_REMAINING_MICRODOLLARS: '10000000',
      }),
      ''
    );
    expect(empty.cloudAgentConfigValid).toBe(true);
    expect(empty.cloudAgentExemptOrgIds.size).toBe(0);
    expect(empty.cloudAgentShadowUserIds.size).toBe(0);
    expect(empty.cloudAgentShadowOrgIds.size).toBe(0);
  });

  it('requires UUIDs in organization allowlists and keeps user IDs opaque', () => {
    const organizationId = randomUUID();
    const opaqueUserId = 'oauth/provider/user-1';
    const valid = billingConfigFromEnv(
      env({
        CONTAINER_BILLING_SERVICES: 'cloud-agent-next',
        CONTAINER_BILLING_CLOUD_AGENT_ORG_IDS: '',
        CONTAINER_BILLING_CLOUD_AGENT_EXEMPT_ORG_IDS: organizationId,
        CONTAINER_BILLING_CLOUD_AGENT_SHADOW_USER_IDS: opaqueUserId,
        CONTAINER_BILLING_CLOUD_AGENT_SHADOW_ORG_IDS: organizationId.toUpperCase(),
        CONTAINER_BILLING_WARN_REMAINING_MICRODOLLARS: '10000000',
      }),
      ''
    );
    expect(valid.cloudAgentConfigValid).toBe(true);
    expect(valid.cloudAgentExemptOrgIds.has(organizationId)).toBe(true);
    expect(valid.cloudAgentShadowUserIds.has(opaqueUserId)).toBe(true);
    expect(valid.cloudAgentShadowOrgIds.has(organizationId)).toBe(true);

    const invalidExempt = billingConfigFromEnv(
      env({
        CONTAINER_BILLING_SERVICES: 'cloud-agent-next',
        CONTAINER_BILLING_CLOUD_AGENT_ORG_IDS: '',
        CONTAINER_BILLING_CLOUD_AGENT_EXEMPT_ORG_IDS: 'acme-team',
        CONTAINER_BILLING_WARN_REMAINING_MICRODOLLARS: '10000000',
      }),
      ''
    );
    expect(invalidExempt.cloudAgentConfigValid).toBe(false);
    expect(invalidExempt.cloudAgentExemptOrgIds.size).toBe(0);

    const invalidShadowOrg = billingConfigFromEnv(
      env({
        CONTAINER_BILLING_SERVICES: 'cloud-agent-next',
        CONTAINER_BILLING_CLOUD_AGENT_ORG_IDS: '',
        CONTAINER_BILLING_CLOUD_AGENT_SHADOW_ORG_IDS: 'acme-team',
        CONTAINER_BILLING_WARN_REMAINING_MICRODOLLARS: '10000000',
      }),
      ''
    );
    expect(invalidShadowOrg.cloudAgentConfigValid).toBe(false);
    expect(invalidShadowOrg.cloudAgentShadowOrgIds.size).toBe(0);
  });

  it('treats an explicitly empty service list as valid disabled configuration', async () => {
    vi.resetModules();
    const { billingConfigFromEnv: parse } = await import('./billing-config');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const config = parse(
      {
        CONTAINER_BILLING_SERVICES: '',
        CONTAINER_BILLING_USER_IDS: '',
        CONTAINER_BILLING_ORG_IDS: '',
        CONTAINER_BILLING_CLOUD_AGENT_ORG_IDS: '',
        CONTAINER_BILLING_WARN_REMAINING_MICRODOLLARS: '10000000',
      },
      ''
    );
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

    const missing = parse(
      {
        CONTAINER_BILLING_CLOUD_AGENT_ORG_IDS: '',
        CONTAINER_BILLING_WARN_REMAINING_MICRODOLLARS: '10000000',
      },
      ''
    );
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
    const malformed = parseMalformed(
      {
        CONTAINER_BILLING_SERVICES: 'cloud-agent-next,',
        CONTAINER_BILLING_CLOUD_AGENT_ORG_IDS: '',
        CONTAINER_BILLING_WARN_REMAINING_MICRODOLLARS: '10000000',
      },
      ''
    );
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
    const wildcard = parse(
      {
        CONTAINER_BILLING_SERVICES: 'cloud-agent-next',
        CONTAINER_BILLING_CLOUD_AGENT_ORG_IDS: '',
        CONTAINER_BILLING_CLOUD_AGENT_EXEMPT_ORG_IDS: '*',
        CONTAINER_BILLING_WARN_REMAINING_MICRODOLLARS: '10000000',
      },
      ''
    );
    expect(wildcard.cloudAgentConfigValid).toBe(false);
    expect(wildcard.cloudAgentExemptOrgIds.size).toBe(0);
    expect(JSON.parse(error.mock.calls[0][0])).toMatchObject({
      invalidFields: ['CONTAINER_BILLING_CLOUD_AGENT_EXEMPT_ORG_IDS'],
    });

    vi.resetModules();
    const { billingConfigFromEnv: parseMalformed } = await import('./billing-config');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const malformedError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const malformed = parseMalformed(
      {
        CONTAINER_BILLING_SERVICES: 'cloud-agent-next',
        CONTAINER_BILLING_CLOUD_AGENT_ORG_IDS: '',
        CONTAINER_BILLING_CLOUD_AGENT_EXEMPT_ORG_IDS: 'org-1,',
        CONTAINER_BILLING_WARN_REMAINING_MICRODOLLARS: '10000000',
      },
      ''
    );
    expect(malformed.cloudAgentConfigValid).toBe(false);
    expect(malformed.cloudAgentExemptOrgIds.size).toBe(0);
    expect(JSON.parse(malformedError.mock.calls[0][0])).toMatchObject({
      invalidFields: ['CONTAINER_BILLING_CLOUD_AGENT_EXEMPT_ORG_IDS'],
    });
  });

  it.each(['production', 'staging', 'prod'])(
    'rejects shadow wildcards when WORKER_ENV is %s',
    async workerEnv => {
      vi.resetModules();
      const { billingConfigFromEnv: parseProduction } = await import('./billing-config');
      vi.spyOn(console, 'log').mockImplementation(() => {});
      const productionError = vi.spyOn(console, 'error').mockImplementation(() => {});
      const productionWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const production = parseProduction(
        {
          WORKER_ENV: workerEnv,
          CONTAINER_BILLING_SERVICES: 'cloud-agent-next',
          CONTAINER_BILLING_CLOUD_AGENT_ORG_IDS: '',
          CONTAINER_BILLING_CLOUD_AGENT_SHADOW_USER_IDS: '*',
          CONTAINER_BILLING_CLOUD_AGENT_SHADOW_ORG_IDS: '*',
          CONTAINER_BILLING_WARN_REMAINING_MICRODOLLARS: '10000000',
        },
        ''
      );
      expect(production.cloudAgentConfigValid).toBe(false);
      expect(production.cloudAgentShadowUserIds.size).toBe(0);
      expect(production.cloudAgentShadowOrgIds.size).toBe(0);
      expect(productionWarn).not.toHaveBeenCalled();
      expect(JSON.parse(productionError.mock.calls[0][0])).toMatchObject({
        invalidFields: [
          'CONTAINER_BILLING_CLOUD_AGENT_SHADOW_USER_IDS',
          'CONTAINER_BILLING_CLOUD_AGENT_SHADOW_ORG_IDS',
        ],
      });
    }
  );

  it('accepts and warns for non-production shadow wildcards', async () => {
    vi.resetModules();
    const { billingConfigFromEnv: parseDevelopment } = await import('./billing-config');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const developmentError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const developmentWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const development = parseDevelopment(
      {
        WORKER_ENV: 'development',
        CONTAINER_BILLING_SERVICES: 'cloud-agent-next',
        CONTAINER_BILLING_CLOUD_AGENT_ORG_IDS: '',
        CONTAINER_BILLING_CLOUD_AGENT_SHADOW_USER_IDS: '*',
        CONTAINER_BILLING_CLOUD_AGENT_SHADOW_ORG_IDS: '*',
        CONTAINER_BILLING_WARN_REMAINING_MICRODOLLARS: '10000000',
      },
      ''
    );
    expect(development.cloudAgentConfigValid).toBe(true);
    expect([...development.cloudAgentShadowUserIds]).toEqual(['*']);
    expect([...development.cloudAgentShadowOrgIds]).toEqual(['*']);
    expect(developmentError).not.toHaveBeenCalled();
    expect(JSON.parse(developmentWarn.mock.calls[0][0])).toMatchObject({
      event: 'container_billing_configuration_wildcard',
      fields: [
        'CONTAINER_BILLING_CLOUD_AGENT_SHADOW_USER_IDS',
        'CONTAINER_BILLING_CLOUD_AGENT_SHADOW_ORG_IDS',
      ],
    });
  });

  it('rejects ambiguous wildcard entries outside production', async () => {
    vi.resetModules();
    const { billingConfigFromEnv: parseAmbiguous } = await import('./billing-config');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const ambiguousError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const ambiguous = parseAmbiguous(
      {
        WORKER_ENV: 'development',
        CONTAINER_BILLING_SERVICES: 'cloud-agent-next',
        CONTAINER_BILLING_CLOUD_AGENT_ORG_IDS: '',
        CONTAINER_BILLING_CLOUD_AGENT_SHADOW_ORG_IDS: 'org-*',
        CONTAINER_BILLING_WARN_REMAINING_MICRODOLLARS: '10000000',
      },
      ''
    );
    expect(ambiguous.cloudAgentConfigValid).toBe(false);
    expect(ambiguous.cloudAgentShadowOrgIds.size).toBe(0);
    expect(JSON.parse(ambiguousError.mock.calls[0][0])).toMatchObject({
      invalidFields: ['CONTAINER_BILLING_CLOUD_AGENT_SHADOW_ORG_IDS'],
    });
  });
});
