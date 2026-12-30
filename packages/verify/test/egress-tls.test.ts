import { describe, expect, it } from 'vitest';
import {
  EGRESS_TLS_12_COMPAT_CIPHERS,
  EGRESS_TLS_13_COMPAT_CIPHERS,
  EGRESS_TLS_COMPAT_CURVES,
  EGRESS_TLS_STRICT_CIPHERS,
  EGRESS_TLS_STRICT_CURVES,
} from '../src/egress-tls.js';

describe('egress TLS policy constants', () => {
  it('preserves the canonical curve ordering with hybrid PQC and P-384 first', () => {
    expect(EGRESS_TLS_STRICT_CURVES).toBe('SecP384r1MLKEM1024:secp384r1');
    expect(EGRESS_TLS_COMPAT_CURVES).toBe(
      'SecP384r1MLKEM1024:secp384r1:X25519MLKEM768:X25519:prime256v1'
    );
    expect(EGRESS_TLS_COMPAT_CURVES.split(':').slice(0, 2)).toEqual(
      EGRESS_TLS_STRICT_CURVES.split(':')
    );
  });

  it('preserves strict TLS 1.3 and ECDHE+AEAD TLS 1.2 cipher policies', () => {
    expect(EGRESS_TLS_STRICT_CIPHERS).toBe('TLS_AES_256_GCM_SHA384');
    expect(EGRESS_TLS_13_COMPAT_CIPHERS).toBe(
      'TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256:TLS_AES_128_GCM_SHA256'
    );
    expect(EGRESS_TLS_12_COMPAT_CIPHERS).toBe(
      'TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256:TLS_AES_128_GCM_SHA256:ECDHE-ECDSA-AES256-GCM-SHA384:ECDHE-RSA-AES256-GCM-SHA384:ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES128-GCM-SHA256'
    );
    expect(EGRESS_TLS_13_COMPAT_CIPHERS.startsWith(EGRESS_TLS_STRICT_CIPHERS)).toBe(true);
  });
});
