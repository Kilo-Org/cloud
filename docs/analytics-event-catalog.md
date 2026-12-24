# Analytics Event Catalog

Authoritative catalog for the shared analytics event contract
(`packages/app-shared/src/analytics/`, P1-A-07a / DEC-05). The map and its
strict Zod schemas live in `event-map.ts`; this document records the
operational contract: identity, privacy, delivery, retention, deletion, and
the recorded exclusions.

## Scope and authority

- One source of truth for event names and payload shapes:
  `ANALYTICS_EVENT_SCHEMAS` in `packages/app-shared/src/analytics/event-map.ts`.
  The inferred `AnalyticsEventMap` types drive the typed mobile and browser
  extension capture helpers (`apps/mobile/src/lib/analytics/posthog.ts`,
  `apps/extension/src/shared/analytics.ts`) and durable-outbox validation
  (`packages/db/src/operation-ledger.ts`, Wave 2).
- Every object schema (including each arm of a dual-client union) is
  `.strict()`; values are restricted to stable enum strings, integer counts,
  `duration_ms` integers, booleans, bounded 3-letter lowercase currency codes,
  and non-negative numeric amounts (`amount_paid_usd` is not restricted to
  integers). The `app_startup` payloads are typed by their strict catalog
  schema; its metric keys are still checked against the deny-list at runtime
  capture.
- Dual-client events (`message_sent`, `conversation_created`,
  `kilo_pass_purchase_completed`) accept one of two strict payload arms — the
  existing mobile shape or the browser/web shape — and reject mixed and
  unknown-key payloads. `message_sent` requires one of `surface` or `mode`, so
  it rejects an empty payload; `conversation_created` accepts `{}` on its
  extension arm because `mode` is optional; `kilo_pass_purchase_completed`
  accepts `{}` on its mobile arm and the bounded Stripe summary on its web arm.
  `claw_weather_location_selected` uses one strict object with optional
  `source`, so both the mobile `{}` and web `{ source }` payloads are valid.
- New event names are snake_case. Existing names are grandfathered verbatim in
  `LEGACY_EVENT_NAMES` (frozen, no additions) — the kebab-case KiloClaw
  onboarding names are locked to AppsFlyer dashboards.

## Identity

- `distinct_id` is the identity channel, **not** an event property. The DEC-05
  property deny-list does not apply to it. Mobile `identifyUser(email)` keeps
  the existing mobile convention; the authenticated browser provider identifies
  by the resolved opaque account id and never sends raw email or display name
  as person properties. Browser identification waits for the resolved account
  id instead of falling back to email.
- PostHog event sanitization also drops raw identity keys (`email`, `$email`,
  `name`, `$name`) from event properties, `$set`, `$set_once`, and nested
  person-property objects as a defense-in-depth guard.
- The deterministic outbox `event_uuid` (Wave 2) is event identity for
  at-least-once delivery and deduplication, not content. It is allowed because
  the resource-ID rule matches only keys ending in `_id`.
- An ambiguous phase uses a distinct qualified identity. Reconciliation can
  then emit the definitive event without duplicating either phase.

## Privacy deny-list (DEC-05)

Prohibited in analytics payloads (enforced by schema and test): raw prompts,
message content, URLs, repository names, comments, emails, tokens, secrets,
transaction IDs, and resource IDs. The predicate (`privacy.ts`) rejects any key
segment named `email`, `url`, `repo`, `prompt`, `content`, `token`, `secret`,
`password`, `passwd`, `auth`, `key`, `credential`, `transaction`, `comment`, or
`message` (with optional letter suffix), and any key ending in `_id`. The
`repo_count` and `auth_ready` metrics are explicit carve-outs. Allowed: stable
enum strings, integer counts, `duration_ms` integers, booleans, bounded
3-letter lowercase currency codes, and non-negative numeric amounts.

A cataloged event's own schema may declare a denied term as a closed enum, and
runtime redaction reads those carve-outs from the schema: `auth_method` on
`ssh_connect_succeeded` and `ssh_connect_failed` is the only one. The carve-out
requires a closed enum (`z.enum`, a literal, or a union of those); a free-text
property that happens to carry a denied name is not carved out. The same key on
another event, or on an uncataloged dynamic payload, is still scrubbed.

Two enforcement layers:

- Compile time: the strict object schemas cannot carry a prohibited key.
- Runtime: the uncataloged `captureEvent` overload (mobile AppsFlyer mirror
  only) and the `app_startup` payload redact prohibited keys before capture.

## Delivery model

| Phase | Event class | Delivery | Duplication semantics | Owner of truth |
|---|---|---|---|---|
| Accepted | Every non-`*_settled` event | Best-effort: client SDK direct (mobile) or an existing server helper such as `trackKiloPassPurchaseCompleted` (web). No outbox row. | Client SDKs and PostHog deduplicate where supported; best-effort may drop under transport failure. | Authoritative boundary of the underlying action (e.g. UI action, post-commit acceptance). Never an outcome authority. |
| Terminal | `*_settled` events | Durable outbox (Wave 2): insert in the same transaction as the ledger settle, drained by the web cron. | At-least-once. Deterministic `event_uuid` (UUIDv5) dedupes; duplicates possible only in the crash window between send and mark. | The authoritative acceptance boundary per domain (see event table). |

`phase: 'accepted'` events are explicitly best-effort and never insert outbox
rows. Only terminal outcomes get durable delivery. `session_created` fires
after `prepareSession` returns and is cataloged as accepted-phase metadata,
not a terminal outcome.

## Retention and deletion (DEC-01)

- Ledger rows (`operation_ledgers`): expire 30 days after `admitted_at`.
- Outbox rows (`analytics_event_outbox`): delivered rows purge after 7 days,
  terminal-failed after 30 days. The cron purges both and settles expired
  non-terminal ledger rows as `failed` (`expired_unsettled`, no outbox event).
- User deletion: `softDeleteUser` in `apps/web/src/lib/user/index.ts` deletes
  `operation_ledgers` rows by `kilo_user_id` and `analytics_event_outbox`
  rows by `distinct_id` **before** email anonymization (the server outbox
  `distinct_id` is the email).
- Events delivered directly by client SDKs (accepted-phase) follow the
  PostHog project retention policy; they carry no PII by schema.

## Event table

Columns: name — owner — business question — authoritative source boundary —
privacy class — delivery. "Best-effort (SDK)" means the mobile PostHog SDK
captures at the client action. "Best-effort (server)" uses the owning web
helper, such as `apps/web/src/lib/kilo-pass/posthog-tracking.ts`.

### Existing mobile events (grandfathered names and shapes)

| Event | Owner | Business question | Source boundary | Privacy class | Delivery |
|---|---|---|---|---|---|
| `session_viewed` | Mobile app | Which sessions are opened, and how? | Client: session detail rendered with `via` known | Enums only (`surface`, `via`) | Best-effort (SDK) |
| `message_sent` | Mobile app + browser extension | How many messages are sent per surface or extension mode? | Client: send succeeded (mobile); agent run started (extension) | One-of enums (mobile `surface`; extension `mode`) | Best-effort (SDK) |
| `session_created` | Mobile app | How often is a cloud session created? | Client: `prepareSession` returned — accepted-phase metadata, not a terminal outcome | Literal enum (`surface`) | Best-effort (SDK) |
| `permission_responded` | Mobile app | How do users answer permission requests? | Client: response submitted | Enums only (`surface`, `response`) | Best-effort (SDK) |
| `question_answered` | Mobile app | How often do users answer vs skip questions? | Client: answer/reject submitted | Enum + boolean (`surface`, `skipped`) | Best-effort (SDK) |
| `conversation_created` | Mobile app + browser extension | How often are KiloClaw and extension conversations started? | Client: conversation created (mobile); extension conversation or agent session created (extension) | One-of: mobile literal enum (`surface`); extension optional enum (`mode`) | Best-effort (SDK) |
| `instance_action` | Mobile app | Which instance lifecycle actions do users take? | Client: action issued | Enums only (`surface`, `action`) | Best-effort (SDK) |
| `feedback_submitted` | Mobile app | What is the feedback sentiment mix? | Client: feedback submitted | Enum only (`sentiment`) | Best-effort (SDK) |
| `organization_member_invited` | Mobile app + web | How often are members invited, and to which role? | Client: invite succeeded | Enum only (`role`) | Best-effort (SDK / `posthog-js`) |
| `kilo_pass_purchase_started` | Mobile app | How often do purchase flows start? | Client: purchase request issued | None (`{}`) | Best-effort (SDK) |
| `kilo_pass_purchase_completed` | Web + mobile | Purchase completion precedent (see Exclusions) | Post-commit acceptance boundary, untouched | One-of: mobile none (`{}`); web Stripe summary (`channel`, `tier`, `cadence`, `purchase_kind`, non-negative `amount_paid_usd`, 3-letter lowercase `currency`, `livemode`) | Best-effort (server via shared catalog helper) |
| `kilo_pass_purchase_failed` | Mobile app | How often do purchase flows fail? | Client: purchase error | Optional enums + metric (`reason`, `step`, `duration_ms`); empty payload stays valid; no current producer passes the optional fields yet | Best-effort (SDK) |
| `app_startup` | Mobile app | How long does cold start take per gate? | Client: first launch drain | Typed by the strict catalog schema (`outcome` enum + numeric marks); keys runtime-checked against the deny-list | Best-effort (SDK) |

### Web events

| Event | Owner | Business question | Source boundary | Privacy class | Delivery |
|---|---|---|---|---|---|
| `ux_failure` | Web app | Which user-facing error toasts/dead ends occur, by bounded code? | Client: `showErrorToast` shown (`apps/web/src/lib/observability/error-toast.ts`) | Enums only (`surface`, `code`, optional `flow`/`step` enums) — no message text or PII | Best-effort (`posthog-js` via `showErrorToast`) |

### Browser extension events

These accepted-phase events are emitted by the browser extension through the
shared typed `captureEvent` helper. All are best-effort client SDK captures.

| Event | Owner | Business question | Source boundary | Privacy class | Delivery |
|---|---|---|---|---|---|
| `extension_signed_in` | Browser extension | Which sign-in paths activate an analytics session? | Client: signed-in transition with an email after analytics init | Enum only (`source`) | Best-effort (SDK) |
| `extension_signed_out` | Browser extension | Why do extension analytics sessions end? | Client: explicit sign-out or session-expiry reset before client reset | Enum only (`reason`) | Best-effort (SDK), sent instantly |
| `extension_active` | Browser extension | How many signed-in users open the extension per day? | Client: signed-in panel activation, at most once per user per local day | None (`{}`) | Best-effort (SDK), sent instantly |

### KiloClaw onboarding events (legacy kebab-case, AppsFlyer-locked)

Names are locked because they feed AppsFlyer dashboards; do not rename.
Captured through the AppsFlyer SDK and mirrored into PostHog via the uncataloged
`captureEvent` overload in `apps/mobile/src/lib/analytics/posthog.ts`.

| Event | Owner | Business question | Source boundary | Privacy class | Delivery |
|---|---|---|---|---|---|
| `onboarding-entered` | KiloClaw onboarding | Onboarding starts | Client: onboarding screen | None (`{}`) | AppsFlyer + best-effort mirror |
| `provision-requested` | KiloClaw onboarding | Provision requests | Client: provision issued | None (`{}`) | AppsFlyer + best-effort mirror |
| `provision-succeeded` | KiloClaw onboarding | Successful provisions | Client: provision success | None (`{}`) | AppsFlyer + best-effort mirror |
| `provision-failed` | KiloClaw onboarding | Provision failures by category | Client: provision failure | Enum only (`category`) | AppsFlyer + best-effort mirror |
| `access-required-shown` | KiloClaw onboarding | Access-blocked screens by subcase | Client: access-required UI shown | Enum only (`subcase`) | AppsFlyer + best-effort mirror |
| `completion-reached` | KiloClaw onboarding | Onboarding completion | Client: completion screen | None (`{}`) | AppsFlyer + best-effort mirror |
| `claw_weather_location_selected` | KiloClaw onboarding | Weather location selection | Client: location chosen | One-of: mobile none (`{}`); web source enum (`source`: `browser` or `text`) | AppsFlyer + best-effort mirror |
| `claw_weather_location_skipped` | KiloClaw onboarding | Weather location skip | Client: location skipped | None (`{}`) | AppsFlyer + best-effort mirror |

### AppsFlyer mirror

| Event | Owner | Business question | Source boundary | Privacy class | Delivery |
|---|---|---|---|---|---|
| `login` | Auth (mobile) | Login funnel visibility in product analytics | Client: AppsFlyer auth mirror | None (`{}` today; dynamic properties redacted at runtime) | AppsFlyer + best-effort mirror |

### Accepted-phase privacy-minimal events

These accepted-phase events carry only a stable enum (and, for consent, a
boolean) at the authoritative boundary. None are terminal outcomes; all are
best-effort.

| Event | Owner | Business question | Source boundary | Privacy class | Delivery |
|---|---|---|---|---|---|
| `logout` | Auth (mobile) | Logout occurred | Client: `signOut` before telemetry discard | None (`{}`) | Best-effort (SDK), flush then discard |
| `consent_outcome` | Consent (mobile) | Consent accept/optional/revoke | Client: storage write on real change | Enum + boolean (`action`, `optional`) | Best-effort (SDK); enable-side on PostHog ready |
| `notification_permission_responded` | Notifications (mobile) | Permission grant/deny | Client: live permission request returned | Enum (`outcome`) | Best-effort (SDK) |
| `notification_token_updated` | Notifications (mobile) | Token register/unregister | Client: mutate succeeded | Enum (`action`) | Best-effort (SDK) |
| `organization_member_joined` | Organizations (web) | Invite accepted into membership | Server: `acceptOrganizationInvite` when `membershipInserted` | Enum (`role`) | Best-effort (server via shared catalog helper) |

### SSH client events (privacy-minimal)

The SSH events carry closed allowlists only: a failure category, a credential
kind, a direction, and an outcome. No host, username, target, path, command, or
key material is part of any payload. Reconnect spans report automatic recovery;
session establishment reports only the initial connect and a manual retry.

| Event | Owner | Business question | Source boundary | Privacy class | Delivery |
|---|---|---|---|---|---|
| `ssh_connect_succeeded` | SSH (mobile) | Are sessions established, and with which credential kind? | Client: shell opened after the hop chain authenticated | Enums (`category`, `authMethod`) | Best-effort (SDK) |
| `ssh_connect_failed` | SSH (mobile) | Why do connection attempts end? | Client: attempt ended closed (retries exhausted or non-retryable) | Enums (`category`, `authMethod`) | Best-effort (SDK) |
| `ssh_reconnect` | SSH (mobile) | How often does automatic recovery succeed, stop for input, or give up? | Client: a dropped session's retry sequence ends | Enum (`outcome`) | Best-effort (SDK) |
| `ssh_sftp_transfer` | SSH (mobile) | Which transfers and failures does the file browser see? | Client: a transfer run ends (completed, failed, cancelled) | Enums (`direction`, `outcome`, `category`) | Best-effort (SDK) |
| `ssh_forward_started` | SSH (mobile) | Which forwards start, by direction? | Client: `startForward` returned a listener | Enums (`direction`, `category: none`) | Best-effort (SDK) |
| `ssh_forward_failed` | SSH (mobile) | Which forward starts fail, by direction and category? | Client: `startForward` rejected | Enums (`direction`, `category`) | Best-effort (SDK) |
| `ssh_export` | SSH (mobile) | Did a backup export settle? | Client: export flow ended | Enums (`outcome`, `category`) | Best-effort (SDK) |
| `ssh_import` | SSH (mobile) | Did a backup import settle? | Client: import flow ended | Enums (`outcome`, `category`) | Best-effort (SDK) |
| `ssh_sandbox_terminal` | SSH (mobile) | How does a Cloud Agent terminal end? | Client: terminal state published (connected, stopped, exited, failed) | Enum (`outcome`) | Best-effort (SDK) |

### Terminal outcome events (durable outbox, Wave 2)

These are the only events the durable outbox may emit. They carry the DEC-05
base fields (`source`, `surface`, `phase: 'terminal'`, `outcome`) and bounded
metric fields. Emitted at the authoritative acceptance boundary, never at HTTP
receipt.

| Event | Owner | Business question | Source boundary | Privacy class | Delivery |
|---|---|---|---|---|---|
| `session_create_settled` | cloud-agent-next handler | Did cloud session creation settle, and how? | Durable DO registration + initial admission succeeded; allocation-failure stages; takeover reconcile | Enums + counts + `duration_ms` + boolean | Durable outbox |
| `pr_operation_settled` | github-pr-review router | Did the PR operation (merge/review/comment) settle? | GitHub committed response; ambiguity reconciled (or `unresolved`) | Enums + `duration_ms` | Durable outbox |
| `security_command_settled` | security-sync worker + web handler | Did the security command (sync/dismiss) settle? | Command status transition to terminal; pre-acceptance definitive failure | Enums + counts + `duration_ms` | Durable outbox |
| `code_review_settled` | code-review router | Did the code review operation settle? | Code review committed response; ambiguity reconciled | Enums (`surface`, `intent`) + `duration_ms` | Durable outbox |
| `purchase_settled` | kilo-pass store purchase | Did the store purchase settle? | Store purchase post-commit acceptance | Enums (`surface`, `intent`) + `duration_ms` | Durable outbox |

## Recorded exclusions

- `kilo_pass_purchase_completed` precedent: post-commit acceptance boundary,
  existing call sites, untouched by the outbox work. Cataloged as accepted
  phase; not an outcome authority.
- Remote (CLI) session creation emits no `session_create_settled` in this
  package: the authoritative boundary is the session-ingest Durable Object,
  which has no Postgres path in scope. Duplicate-admission safety is still
  delivered by the DO `mutationId` dedupe; terminal analytics for remote
  creation is future work.
- `session_created` fires after `prepareSession` returns; it is accepted-phase
  metadata, never a terminal outcome, and is not moved or renamed.
- `app_startup` payloads are typed by the strict catalog schema (`outcome`
  enum + numeric timing marks); its keys are checked against the deny-list at
  runtime capture.
- The uncataloged mobile `captureEvent` overload is sanctioned for the
  AppsFlyer mirror path only. `appsflyer.ts` `trackEvent` forwards the locked
  funnel names through consent, generation, and privacy checks.
- KiloClaw component call sites keep calling the typed `captureEvent`; their
  event names have exact map entries and compile unedited. KiloClaw files are
  never edited by the analytics contract.
- `login` is a raw string at the auth call site (AppsFlyer-mirrored); it is
  cataloged with an empty schema because the mirror values are dynamic and
  runtime-redacted.
- Mobile screen tracking never reports the redirect-only routes `(app)` and
  `(app)/index` (`apps/mobile/src/lib/hooks/screen-tracking-decision.ts:15`).
- Mobile screen tracking never reports a route whose segments contain
  `kiloclaw` (same file, line 72). `$screen` volume steps down at the release
  that ships this, and any dashboard that counts KiloClaw screens loses those
  rows.
- `interrupted` and `superseded` outcomes are structurally unused for the
  Security domain in this package; the shared enum reserves them for other
  domains.
- Organization member writes emit no terminal outcome event. The role UPDATE
  and the membership DELETE are idempotent under
  `UQ_organization_memberships_org_user`, so they carry no operation ledger, and
  only the ledger helpers may insert outbox rows. The audit log
  (`organization_audit_logs`) stays the record of these writes.

## Adding an event

1. Add a snake_case name constant and a strict Zod schema to
   `event-map.ts`; the map and the inferred `AnalyticsEventMap` extend
   automatically.
2. Every new terminal outcome event carries the DEC-05 base fields.
3. Add the row to this catalog with owner, business question, source
   boundary, privacy class, delivery, and duplication semantics.
4. Do not add to `LEGACY_EVENT_NAMES`; it is frozen.
