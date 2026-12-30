# Post-Quantum Cryptography (PQC) Standards, Ownership, and Vendor Governance

This document defines Kilo's target cryptographic standards, trust-surface ownership, CI regression
controls, and vendor readiness governance aligned with NSA Cybersecurity Advisory PP-26-4956
(*Immediate Actions to Push Toward Post-Quantum*, December 2026) and CNSS Policy 15 (CNSA 2.0 and
interim CNSA 1.0).

Detailed internal operational inventories, remediation milestones, and active exception records are
maintained in private internal security tracking rather than this public repository.

## Target Cryptographic Profiles

| Function | CNSA 2.0 Target | Interim CNSA 1.0 Baseline | Prohibited for New Code |
|---|---|---|---|
| Symmetric encryption | AES-256 (FIPS 197) | AES-256 (FIPS 197) | AES-128, AES-192, ChaCha20, 3DES, RC4 |
| Key establishment | ML-KEM-1024 (FIPS 203), RFC 10024 `SecP384r1MLKEM1024` | ECDH P-384, DH >= 3072, RSA >= 3072 | X25519, P-256, RSA-2048, DH < 3072 |
| Digital signatures | ML-DSA-87 (FIPS 204); LMS / XMSS (SP 800-208) for software signing | ECDSA P-384, RSA >= 3072 | Ed25519/EdDSA, ECDSA P-256, RSA < 3072, DSA |
| Cryptographic hashing | SHA-384 or SHA-512 (FIPS 180-4) | SHA-384 (FIPS 180-4) | MD5, SHA-1, SHA-256 for new security digests/MACs |
| Transport (TLS) | TLS 1.3 only with CNSA 2.0 / RFC 10024 hybrid key exchange | TLS 1.3 preferred; TLS 1.2 AEAD-only where required | TLS 1.0, TLS 1.1, non-AEAD ciphers, plaintext external links |
| PKI roots & CAs | ML-DSA-87 roots as ecosystem matures | RSA >= 3072 or ECDSA P-384 roots & intermediates | Expired roots, RSA-2048/SHA-1 roots, unowned CAs |

## Trust-Surface Ownership

Critical cryptographic, PKI, TLS termination, and signing surfaces are assigned explicit code
ownership in `.github/CODEOWNERS`:

| Surface | Repository Paths | Owner |
|---|---|---|
| Identity & workload token issuers | `services/uts/`, `services/uts-feed/`, `services/sts/` | `@Kilo-Org/cloud-codeowners` |
| GitHub relay & egress TLS | `services/github-app-relay/`, `services/github-egress/` | `@Kilo-Org/cloud-codeowners` |
| Sandbox proxy CA & release verification | `services/sandbox-egress/`, `services/cloud-agent-next/` | `@Kilo-Org/cloud-codeowners` |
| Mobile & extension signing / local protection | `apps/mobile/modules/home-widget-refresh/`, `apps/mobile/app.config.ts`, `apps/mobile/eas.json`, `apps/extension/` | `@Kilo-Org/cloud-codeowners` |
| Production non-secret crypto config | `config/env/`, `docs/security/` | `@Kilo-Org/cloud-codeowners` |

## CI Crypto-Regression Guard

`scripts/pqc-crypto-guard.mjs` (executed by `node --test scripts/pqc-crypto-guard.test.mjs` in the `repo-guards` CI job) enforces a
ratchet across tracked production sources:

- Blocks net-new `MD5`, `SHA-1`, non-PQ `ELBSecurityPolicy-TLS13-1-2-*` policies, `ec_paramgen_curve:P-256`
  certificate generation, and non-CNSA Android `KeyGenParameterSpec.Builder` key sizes (AES < 256, EC < P-384).
- Requires removing each legacy waiver entry in the same PR that remediates the underlying site so
  retired primitives cannot be reintroduced.
- Excludes local development tooling (`dev/`), the active KiloClaw production service
  (`services/kiloclaw/`, tracked separately), and non-production test, fixture, docs, and spec files
  (along with the guard script itself).

## Vendor PQC Readiness Questionnaire (NSA Action 5)

For managed hosting, CDN, database, identity, payment, email, mobile store, and AI inference
providers, procurement and security reviews track responses to the ASD/CISA/NSA vendor readiness
questions:

1. **TLS 1.3 & Key Exchange:** Does the service support TLS 1.3-only enforcement, `TLS_AES_256_GCM_SHA384`,
   and RFC 10024 `SecP384r1MLKEM1024` or pure `ML-KEM-1024` key establishment? What is the GA timeline?
2. **Certificates & Roots:** Are leaf, intermediate, and root CAs available on ECDSA P-384 / RSA >= 3072
   today, and what is the roadmap for ML-DSA-87 certificates?
3. **Identity & OIDC Signing:** What is the timeline for migrating OIDC/JWKS/SAML/webhook signing off
   RSA-2048/SHA-256 and Ed25519 to ECDSA P-384 and ML-DSA-87?
4. **Data Protection & KMS:** Does data-at-rest encryption use AES-256 with customer-managed key
   rotation options and PQC-ready KMS signing/wrapping algorithms?
5. **Telemetry & Isolation:** Does the platform expose negotiated TLS version, cipher suite, and key
   share fields for live weak-crypto detection, and private/IP-restricted connectivity options?

## Rollout Principles

- **Zero user disruption:** All token, session, cookie, and key migrations use expand-and-contract
  dual-verify rollouts so users are never forced to re-authenticate.
- **Test before production:** Cryptographic and TLS profile changes validate in non-production
  environments and automated tests prior to production rollout.
- **Live detection:** Production observability monitors verify protocol floors and legacy-path
  drain before removing backwards-compatibility verifiers.
- **Spend governance:** Any vendor upgrade or private-networking add-on requires a separate costed
  approval record prior to activation.
