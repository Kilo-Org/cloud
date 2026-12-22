import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  GRAFANA_PROXY_SECRET_HEADER,
  GRAFANA_PROXY_SECRET_NGINX_VAR,
  deriveGrafanaProxySecret,
  fingerprintGrafanaProxySecret,
  withGrafanaProxySecret,
  type GrafanaProxySecretContract,
} from './proxy-secret';

describe('deriveGrafanaProxySecret', () => {
  it('derives the domain-separated SHA-512 hex digest', async () => {
    const expected = createHash('sha512')
      .update('kilo-ops-grafana-proxy:synthetic-key')
      .digest('hex');

    expect(await deriveGrafanaProxySecret('synthetic-key')).toBe(expected);
    expect(await deriveGrafanaProxySecret('synthetic-key')).toMatch(/^[0-9a-f]{128}$/);
    expect(await deriveGrafanaProxySecret('synthetic-key')).not.toBe('synthetic-key');
  });
});

describe('proxy header contract', () => {
  it('derives the nginx header variable from the canonical header name', () => {
    expect(GRAFANA_PROXY_SECRET_HEADER).toBe('X-Kilo-Ops-Proxy-Secret');
    expect(GRAFANA_PROXY_SECRET_NGINX_VAR).toBe('$http_x_kilo_ops_proxy_secret');
  });
});

describe('fingerprintGrafanaProxySecret', () => {
  const contract: GrafanaProxySecretContract = {
    version: 1,
    derivationDomain: 'kilo-ops-grafana-proxy:',
    headerName: GRAFANA_PROXY_SECRET_HEADER,
    nginxVar: GRAFANA_PROXY_SECRET_NGINX_VAR,
  };

  it('identifies the start secret without reusing the header derivation', async () => {
    const expected = createHash('sha512')
      .update(
        `kilo-ops-grafana-proxy-fingerprint:${JSON.stringify([
          contract.version,
          contract.derivationDomain,
          contract.headerName,
          contract.nginxVar,
          'synthetic-key',
        ])}`
      )
      .digest('hex');

    expect(await fingerprintGrafanaProxySecret('synthetic-key')).toBe(expected);
    expect(await fingerprintGrafanaProxySecret('synthetic-key')).not.toBe(
      await deriveGrafanaProxySecret('synthetic-key')
    );
    expect(await fingerprintGrafanaProxySecret('synthetic-key')).not.toBe(
      await fingerprintGrafanaProxySecret('other-key')
    );
  });

  it('changes when the header contract or derivation version changes', async () => {
    const baseline = await fingerprintGrafanaProxySecret('synthetic-key', contract);

    expect(
      await fingerprintGrafanaProxySecret('synthetic-key', {
        ...contract,
        headerName: 'X-Other-Proxy-Secret',
      })
    ).not.toBe(baseline);
    expect(
      await fingerprintGrafanaProxySecret('synthetic-key', {
        ...contract,
        nginxVar: '$http_x_other_proxy_secret',
      })
    ).not.toBe(baseline);
    expect(
      await fingerprintGrafanaProxySecret('synthetic-key', {
        ...contract,
        version: contract.version + 1,
      })
    ).not.toBe(baseline);
    expect(
      await fingerprintGrafanaProxySecret('synthetic-key', {
        ...contract,
        derivationDomain: 'kilo-ops-grafana-proxy:v2:',
      })
    ).not.toBe(baseline);
  });
});

describe('withGrafanaProxySecret', () => {
  it('overwrites an inbound proxy header and preserves the rest of the request', async () => {
    const request = new Request('http://container/api/dashboards', {
      method: 'POST',
      headers: {
        [GRAFANA_PROXY_SECRET_HEADER]: 'inbound',
        'X-WEBAUTH-USER': 'user@example.test',
      },
      body: 'payload',
    });

    const forwarded = withGrafanaProxySecret(request, 'derived');

    expect(forwarded.headers.get(GRAFANA_PROXY_SECRET_HEADER)).toBe('derived');
    expect(forwarded.headers.get('X-WEBAUTH-USER')).toBe('user@example.test');
    expect(forwarded.method).toBe('POST');
    expect(await forwarded.text()).toBe('payload');
  });
});
