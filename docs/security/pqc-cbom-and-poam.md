# Cryptographic inventory and migration plan

Baseline: 2026-12-20. This is a working plan against NSA PP-26-4956, not a compliance attestation. Cloud codeowners coordinate the functional owners below. Update the inventory with each change to a trust boundary, key, certificate or runtime. Review open risks quarterly and retain dated verification evidence before closing a finding.

## Cryptographic bill of materials (CBOM)

Prioritize harvest-now, decrypt-later (HNDL) exposure by how long captured data remains useful. High covers durable customer data and renewable secrets (years); medium covers sessions and short-lived credentials (minutes to days); low covers public material. Low confidentiality risk does not reduce the urgency of signing or trust-chain failures. Managed means the supplier controls the patch level. Unknown fields require supplier evidence. A hybrid exchange does not imply a post-quantum signature.

|Product or service|Runtime or library at baseline|TLS and key establishment|Signatures or authentication|Symmetric and hashing|HNDL|Owner team|
|---|---|---|---|---|---|---|
|Ingress and STS edge|Cloudflare Workers, managed|TLS 1.2/1.3, hybrid available; legacy TLS on issuer|ECDSA or RSA WebPKI|AES-GCM, ChaCha20, SHA-256/384|High|Platform|
|Web and gateway|Vercel managed, Node 24, OpenSSL 3.5|TLS 1.2/1.3, classical and hybrid offers|RSA or ECDSA WebPKI|AES-128-GCM, SHA-256|High|Web|
|GitHub app relay|Debian 12, Caddy 2.6.2|Classical ECDHE, no hybrid|WebPKI|TLS suites negotiated by client|High|Platform|
|GitHub egress|AWS ALB policy 2021-06|TLS 1.2/1.3, classical|ACM certificates|AES-GCM, SHA-256/384|High|Platform|
|Sandbox interception|OpenSSL CLI, patch unknown|TLS, per-host keys|ECDSA P-256 CA and leaves|SHA-256|High|Sandbox|
|Database and pooler|pg 8.23.1, Supabase managed|TLS 1.3, classical P-256 direct|RSA-2048 root|AES-256-GCM, SHA-384; root SHA-256|High|Data|
|UTS, STS and web sessions|jose 6.2.17, jsonwebtoken 9.0.3, next-auth 4.24.15|Edge TLS; HKDF for seals|Ed25519, ES256, HS256|AES-256-GCM, HKDF-SHA-256|Medium|Identity|
|Passkeys and devices|SimpleWebAuthn 14.0.1, Android Keystore and Apple OS APIs|Platform TLS|EdDSA, ES256, RS256|Widget AES-128-GCM, PKCE SHA-256|High|Mobile and Identity|
|Sign-in delivery|Mailgun managed|API TLS 1.2, classical|RSA-2048|AES-128, suite hash to confirm|Medium|Identity|
|App Store purchases|Apple managed PKI|Platform TLS|ES256, legacy RSA roots|SHA-256 and legacy SHA-1|Medium|Billing|
|Proxy releases and SSH|AWS KMS managed|Not a transport|Ed25519|SHA-512|Low|Release|
|Frozen agent and exports|KiloClaw gogcli, version unknown|Password-derived wrapping|Clawbyte Ed25519|AES-128-KW, SHA-256, SHA-1, MD5|High|KiloClaw|

## Phased plan of action and milestones (POA&M)

Targets run from baseline: Phase 0 in week one, Phase 1 in the first quarter, Phase 2 from the second quarter onward. Phase 0 and 1 authorize no incremental spend. These are proposed exit criteria, not completed changes. For each cutover, test compatibility and rollback in non-production first.

|Phase|Action|Findings|Owner and exit evidence|
|---|---|---|---|
|Baseline|REM-00|PQC-001 through PQC-048|Security: retain dated algorithm inventory and repeatable observations for comparison.|
|0|REM-01|PQC-001|Identity: reject TLS 1.0/1.1 on issuer and alternate routes.|
|0|REM-02|PQC-002|Platform: demonstrate relay TLS 1.3, hybrid exchange and P-384 certificate renewal.|
|0|REM-06|PQC-007|Platform: verify hybrid ALB policy and restricted origin access.|
|0|REM-10|PQC-014, PQC-046|Sandbox and Billing: rotate CA and leaves to P-384/SHA-384; remove expired Apple root and verify purchases. Track remaining roots with Apple.|
|0–1|REM-12|PQC-025, PQC-026, PQC-044, PQC-045|Mobile and Identity: migrate existing widget keys to AES-256, retire RSA envelopes after readback and version KDFs. Separate frozen uses below.|
|1|REM-03|PQC-003, PQC-015, PQC-037|Platform: validate edge minimums, certificate chains, DNSSEC delegation and CAA.|
|1|REM-05|PQC-005|Platform: verify Cloud Run ingress policy and HSTS without alternate ingress bypass.|
|1|REM-08|PQC-009, PQC-011, PQC-012|Platform and Data: verify Node hybrid negotiation, database hostname checks and removal or containment of plaintext paths.|
|1 + vendor|REM-09|PQC-010, PQC-016, PQC-043|Data: enforce SSL, alert on downgrades and rehearse CA rollover. Track private connectivity separately.|
|1–2|REM-11|PQC-018, PQC-019, PQC-020, PQC-021, PQC-022, PQC-036|Identity: retire shared JWT secrets, validate discovery and overlapping verification keys before rotating signers; test passkeys and device upgrades.|
|1|REM-13|PQC-028, PQC-029, PQC-031|Web: eliminate deprecated digests, migrate owned MACs and preserve identifier lookups across versions.|
|1|REM-14|PQC-032, PQC-033, PQC-034, PQC-035, PQC-048|Release: verify ML-DSA-87 on owned artifacts, P-384 where constrained, and reject tampering. Track store constraints and frozen distribution separately.|
|1|REM-16|PQC-040, PQC-041|Security: review CBOM and ownership; require dependency-security checks and remove waivers with each fix.|
|1|REM-17|PQC-042|Operations: demonstrate downgrade alerts, routing and recovery with synthetic events.|
|2|REM-04|PQC-004, PQC-006|Platform: obtain managed edge and identity TLS commitments and verify custom domains.|
|2|REM-07|PQC-008|Identity: obtain delivery API roadmap or seek migration approval below.|
|2|REM-15|PQC-013, PQC-017, PQC-023, PQC-024, PQC-027, PQC-030, PQC-038, PQC-039, PQC-047|Security: verify managed roots, federation, protocol MACs, storage key controls, runtimes and interception trust against dated supplier evidence.|

## KiloClaw EOL Retirement Exception Register

Scope: frozen KiloClaw only. No new consumers or copied exceptions. KiloClaw owners must restrict access to existing workloads and review retirement by 2027-03-31 (proposed sunset). Escalate any extension to Security before that date. Close only after removing deployments, revoking credentials and confirming retained data disposition.

|Finding|Frozen use|Control until retirement|
|---|---|---|
|PQC-045|gogcli Google OAuth keyring, PBES2-HS256+A128KW (AES-128-KW)|Isolate keyring storage and restrict token access.|
|PQC-048|Clawbyte Ed25519 payloads|Keep signature verification mandatory; freeze distribution.|
|PQC-025, PQC-026|Legacy RSA envelopes and WinZip PBKDF2-SHA1 exports|Limit decryption and export access; expire archives.|
|PQC-028|MD5 identifiers|Do not use as proof of authenticity.|
|PQC-033|Fly mutable `:latest` image|Freeze publishes and retain deployed digest for rollback.|

## Phase 2 Vendor PQC Engagement Questionnaire & Tracking Table

Draft for ASD/CISA/NSA 2026 readiness discussions. Ask each supplier for a dated response per product, region and plan:

1. Which versions, libraries, modules and subprocessors handle our data? Supply a CBOM, retention periods and validation evidence.
2. Can we enforce TLS 1.3, AES-256-GCM and SHA-384? When will ML-KEM-1024 and `SecP384r1MLKEM1024` be available and default? Which fallbacks remain?
3. What is the ML-DSA-87 roadmap for certificates, identity tokens, firmware and releases? How do customers rotate roots, pinned keys and stored ciphertext without downtime?
4. Provide preview, GA, default and classical retirement dates, interoperability tests, downgrade telemetry, rollback steps and incident notification terms.
5. Which controls require paid tiers, new hardware or contract changes? Name an escalation contact and provide a test environment and documented interim controls.

All rows are unsent drafts. Proposed response targets: A by 2027-04-30, B by 2027-06-30. Owners must record response date, evidence, GA commitment and next review. Escalate missed targets to Security; close only after independent verification.

|Supplier|Owner|Target|Specific evidence requested|
|---|---|---|---|
|Cloudflare|Platform|A|Workers TLS floors, fallback certificates and Containers intercept CA lifecycle|
|Vercel|Web|A|Custom-domain cipher controls and origin protection|
|Supabase|Data|A|Direct and pooled hybrid exchange, root replacement and private routing|
|Mailgun|Identity|A|TLS 1.3 API delivery date and message retention|
|Stytch|Identity|A|Custom-domain chain rotation and authentication token algorithms|
|Atlassian Statuspage|Platform|B|Managed status certificate and TLS policy|
|Stripe|Billing|B|Webhook MAC versioning and API TLS defaults|
|GitHub|Release|A|OIDC keys, SSH, attestations and release verification|
|Infisical|Platform|A|Secret transport, envelope rotation and workload identity|
|WorkOS|Identity|B|Federation metadata and signing key overlap|
|Upstash|Data|A|Redis transport and backup encryption|
|AWS|Platform|A|ALB negotiation, S3 signing and KMS signature verification|
|GCP|Platform|A|Cloud Run policy, workload federation and storage CMEK support|
|Apple|Mobile and Billing|B|APNs, App Store JWS root rollover and signing requirements|
|Google|Mobile|B|Play signing, device keys and OAuth token verification|
|AI inference providers|Gateway|A|Per-provider prompt retention, regional hops and hybrid TLS support|

## Costed Spend Decision Notes

Neither proposal is approved or required for Phase 0 or 1. Obtain a current quote and explicit budget approval before procurement.

- **REM-07 — Mailgun → Resend sign-in email (~$20–$90/mo).** Consider if Mailgun cannot commit to TLS 1.3. Recheck Resend TLS 1.3, AES-256-GCM and X25519MLKEM768; this interim hybrid is not ML-KEM-1024 or end-to-end email encryption. Validate retention, warm SPF/DKIM/DMARC, then route a small cohort. Compare delivery, bounces and successful sign-ins. Restore Mailgun routing on regression without duplicating codes.
- **REM-09 — Supabase PrivateLink / static egress isolation (~$600–$1,500+/mo).** First enforce SSL and monitor plaintext and non-TLS-1.3 sessions. Price endpoints, fixed egress and transfer by region. Validate direct and pooled clients, workers, migrations and failover before restricting public access. Keep the prior verified TLS route available for controlled rollback. Isolation limits exposure but does not replace hybrid key exchange.
