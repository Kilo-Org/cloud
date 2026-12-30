/**
 * Canonical TLS curve-ordering and cipher-suite policy for Node egress services.
 *
 * Prefer CNSA 2.0 hybrid / CNSA 1.0 P-384 first, keeping X25519/P-256 fallback because
 * some GitHub TLS 1.3 edges reject secp384r1-only offers. The compat TLS 1.2 cipher list
 * restricts fallback to ECDHE+AEAD suites only.
 */
export const EGRESS_TLS_STRICT_CURVES = 'SecP384r1MLKEM1024:secp384r1';
export const EGRESS_TLS_COMPAT_CURVES = `${EGRESS_TLS_STRICT_CURVES}:X25519MLKEM768:X25519:prime256v1`;

export const EGRESS_TLS_STRICT_CIPHERS = 'TLS_AES_256_GCM_SHA384';
export const EGRESS_TLS_13_COMPAT_CIPHERS = `${EGRESS_TLS_STRICT_CIPHERS}:TLS_CHACHA20_POLY1305_SHA256:TLS_AES_128_GCM_SHA256`;
export const EGRESS_TLS_12_COMPAT_CIPHERS = `${EGRESS_TLS_13_COMPAT_CIPHERS}:ECDHE-ECDSA-AES256-GCM-SHA384:ECDHE-RSA-AES256-GCM-SHA384:ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES128-GCM-SHA256`;
