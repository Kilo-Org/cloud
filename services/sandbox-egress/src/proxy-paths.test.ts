import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CLAIM_CONFIRMED_FILE,
  DEFAULT_CLAIM_YIELDED_FILE,
  DEFAULT_EXPECTED_EGRESS_IP_FILE,
  DEFAULT_READY_FILE,
  DEFAULT_SIGNAL_MARKER_FILE,
} from './proxy-claim.js';
import * as proxyClaim from './proxy-claim.js';
import * as proxyPaths from './proxy-paths.js';
import * as proxyUpdater from './proxy-updater.js';
import * as stackProxy from './stack-proxy.js';

describe('proxy paths', () => {
  it('keeps volatile markers under /run and persistent state under /var/lib', () => {
    expect(proxyPaths.PROXY_RUNTIME_DIR).toBe('/run/kilo-proxy');
    expect(proxyPaths.DEFAULT_STATE_DIR).toBe('/var/lib/kilo-proxy');
    expect(proxyPaths.DEFAULT_EXPECTED_EGRESS_IP_FILE).toBe('/run/kilo-proxy/expected-egress-ip');
    expect(proxyPaths.DEFAULT_READY_FILE).toBe('/run/kilo-proxy/ready');
    expect(proxyPaths.DEFAULT_CLAIM_CONFIRMED_FILE).toBe('/run/kilo-proxy/claim-confirmed');
    expect(proxyPaths.DEFAULT_SIGNAL_MARKER_FILE).toBe('/var/lib/kilo-proxy/signal-complete');
    expect(proxyPaths.DEFAULT_CLAIM_YIELDED_FILE).toBe('/var/lib/kilo-proxy/claim-yielded');
  });

  it('shares the same defaults across all three entrypoints', () => {
    expect({
      expectedEgressIp: DEFAULT_EXPECTED_EGRESS_IP_FILE,
      ready: DEFAULT_READY_FILE,
      confirmed: DEFAULT_CLAIM_CONFIRMED_FILE,
      signal: DEFAULT_SIGNAL_MARKER_FILE,
      yielded: DEFAULT_CLAIM_YIELDED_FILE,
    }).toEqual({
      expectedEgressIp: proxyPaths.DEFAULT_EXPECTED_EGRESS_IP_FILE,
      ready: proxyPaths.DEFAULT_READY_FILE,
      confirmed: proxyPaths.DEFAULT_CLAIM_CONFIRMED_FILE,
      signal: proxyPaths.DEFAULT_SIGNAL_MARKER_FILE,
      yielded: proxyPaths.DEFAULT_CLAIM_YIELDED_FILE,
    });
    expect(proxyClaim.DEFAULT_READY_FILE).toBe(proxyPaths.DEFAULT_READY_FILE);
    expect(proxyUpdater.DEFAULT_READY_FILE).toBe(proxyPaths.DEFAULT_READY_FILE);
    expect(proxyUpdater.DEFAULT_STATE_DIR).toBe(proxyPaths.DEFAULT_STATE_DIR);
    expect(stackProxy.PROXY_RUNTIME_DIR).toBe(proxyPaths.PROXY_RUNTIME_DIR);
    expect(stackProxy.DEFAULT_READY_FILE).toBe(proxyPaths.DEFAULT_READY_FILE);
    expect(stackProxy.DEFAULT_EXPECTED_EGRESS_IP_FILE).toBe(
      proxyPaths.DEFAULT_EXPECTED_EGRESS_IP_FILE
    );
  });
});
