import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  GRAFANA_PROXY_SECRET_HEADER,
  deriveGrafanaProxySecret,
  fingerprintGrafanaProxySecret,
  withGrafanaProxySecret,
} from './proxy-secret';

describe('deriveGrafanaProxySecret', () => {
  it('matches the SHA-256 derivation performed by the container entrypoint', async () => {
    const expected = createHash('sha256')
      .update('kilo-ops-grafana-proxy:synthetic-key')
      .digest('hex');

    expect(await deriveGrafanaProxySecret('synthetic-key')).toBe(expected);
    expect(await deriveGrafanaProxySecret('synthetic-key')).not.toBe('synthetic-key');
  });
});

describe('fingerprintGrafanaProxySecret', () => {
  it('identifies the start secret without reusing the header derivation', async () => {
    const expected = createHash('sha256')
      .update('kilo-ops-grafana-proxy-fingerprint:synthetic-key')
      .digest('hex');

    expect(await fingerprintGrafanaProxySecret('synthetic-key')).toBe(expected);
    expect(await fingerprintGrafanaProxySecret('synthetic-key')).not.toBe(
      await deriveGrafanaProxySecret('synthetic-key')
    );
    expect(await fingerprintGrafanaProxySecret('synthetic-key')).not.toBe(
      await fingerprintGrafanaProxySecret('other-key')
    );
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
