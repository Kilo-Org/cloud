# Kilo Pass

## Role of This Document

This spec records Kilo Pass business rules: valid states, provider support, credit amounts, eligibility rules,
lifecycle behavior, and known limits. Most sections describe current behavior. A section marked as approved target
behavior is authoritative before implementation and records the behavior that implementation work MUST satisfy. For
all other disagreements while this draft is being aligned retrospectively, code remains authoritative.

Billing-platform behavior shared with other products (Stripe webhook processing, fraud warnings, the Subscription Center
surface, affiliate/referral attribution) is governed by the adjacent specs listed in the Changelog and is summarized
here only where Kilo Pass adds product-specific behavior.

## Status

Draft -- current-code alignment revision created 2026-06-01. The first-fingerprint-claim cooldown in Duplicate-Card
Rules 51-55 and verified KiloClaw hosting intent at Kilo Pass checkout were implemented on 2026-06-05.

## Conventions

The key words "MUST", "MUST NOT", "REQUIRED", "SHALL", "SHALL NOT", "SHOULD", "SHOULD NOT", "RECOMMENDED", "NOT
RECOMMENDED", "MAY", and "OPTIONAL" in this document are to be interpreted as described in BCP 14 [RFC 2119] [RFC 8174]
when, and only when, they appear in all capitals, as shown here.

All monetary amounts are expressed in USD unless stated otherwise. All instants are UTC. Unless stated otherwise,
rounding to whole cents uses round-half-up (ties round toward positive infinity).

## Definitions

- **Subscription row**: A persisted Kilo Pass enrollment at a given **tier** and **cadence**, owned by one **payment
  provider**.
- **Tier**: The price point of the subscription. The tiers are `tier_19` ($19/mo), `tier_49` ($49/mo), and `tier_199`
  ($199/mo).
- **Cadence**: The billing rhythm: `monthly` or `yearly`. Stripe yearly subscriptions are billed once per year but
  receive base credits monthly.
- **Payment provider**: `stripe`, `app_store`, or `google_play`. `app_store` and `google_play` are collectively the
  **store providers**. Persisted representation does not imply that an end-user purchase flow is exposed for that
  provider and cadence.
- **Effective subscription**: The subscription row selected from a user's persisted rows before read-time state
  derivation. Rows are ranked by persisted status and recency (see Subscription Selection and Derived State).
- **Derived state**: A read-time state adjustment applied after effective subscription selection. An open pause event
  derives `paused`. An expired latest store purchase derives `canceled` on the web read path.
- **Ended provider status**: `canceled`, `unpaid`, or `incomplete_expired`. Transitional statuses such as `past_due`,
  `trialing`, `incomplete`, and `paused` are not ended provider statuses.
- **Ended marker**: A non-null persisted `ended_at` value. Some lifecycle paths use this marker in addition to provider
  status. Generic effective subscription selection ranks rows by persisted status and does not inspect the ended marker.
- **Pending cancellation**: A subscription set to cancel at its period end but still within its current paid period.
- **Base credits**: The monthly credit allotment equal to the tier's configured monthly price.
- **Bonus credits**: Additional credits computed as a percentage of the tier's configured monthly price and unlocked by
  usage.
- **Bonus-like issuance item**: An issuance item of kind `bonus`, legacy `promo_first_month_50pct`, or `referral_bonus`.
- **User-global threshold**: The nullable cumulative-usage threshold stored on the user row. A qualifying base-credit
  grant overwrites it with the user's cumulative usage at grant time plus the base-credit amount. The effective trigger
  point subtracts a $1 early-unlock allowance and clamps the result to zero.
- **Monthly ramp**: The default monthly-cadence bonus schedule: 5% in streak month 1, increasing by 5 percentage points
  each streak month to a 40% cap.
- **Streak**: A capped monthly issuance-history scan. The scan walks backward through at most 36 calendar issue months,
  counts issuance months, and allows pause-overlap months to bridge gaps without adding to the count. Stripe yearly
  subscriptions store a streak of `0`.
- **Welcome promo**: A 50% monthly bonus override for eligible first-time subscribers. New grants are recorded as
  `bonus` issuance items.
- **Initial welcome-promo reason**: The nullable reason stored on the earliest issuance for a Stripe monthly
  subscription. Values are `first_payment_fingerprint_claim`, `fingerprint_previously_claimed`, `missing_fingerprint`,
  `no_supported_fingerprint`, `no_positive_settlement`, and `settlement_unresolved`.
- **Welcome-promo fingerprint claim**: A permanent atomic Stripe claim keyed by payment-method type plus fingerprint. It
  stores the first source Stripe invoice and database claim timestamp and is never refreshed. Supported reusable types
  are `card`, `sepa_debit`, `us_bank_account`, `bacs_debit`, and `au_becs_debit`.
- **Paid settlement**: One successful Stripe invoice payment resolved to the payment instrument that settled it and, when
  available, its refundable PaymentIntent or Charge identifier.
- **Eligible duplicate-card purchase**: A first paid monthly or yearly Stripe subscription purchase settled by card.
  Renewals, zero-value starts, later payments for the same subscription, non-card payments, and store-provider purchases
  are not subject to duplicate-card blocking.
- **First fingerprint claimant**: The Kilo user attributed to a card's permanent welcome-promo fingerprint claim by
  joining its source Stripe invoice to an issuance and that issuance to its subscription. Missing attribution is not a
  match and fails open.
- **First-fingerprint-claim cooldown**: The period while a card's permanent first claim is strictly less than 24 hours old
  at database transaction time. Exactly 24 hours is outside the cooldown. Allowed later purchases never refresh or
  replace the first claim, so this is intentionally not a rolling purchase-to-purchase window.
- **Issuance**: A persisted record for one subscription and one **issue month** (a calendar-month anchor such as
  `2026-03-01`).
- **Issuance item**: One credit grant within an issuance, of kind `base`, `bonus`, `promo_first_month_50pct`, or
  `referral_bonus`. New code MUST NOT issue `promo_first_month_50pct`; it remains recognized for idempotency and
  reversal of historical grants.
- **Current issuance**: For monthly cadence, the latest issuance by issue month. For yearly cadence, the issuance
  anchored to the current subscription-month, derived from the next monthly issue cursor or the subscription start.
- **First-time subscriber**: A user with no other Kilo Pass subscription row, regardless of provider or status.
- **Kilo Pass state projection**: The current-period or next-period bonus estimate returned by the Kilo Pass state read
  path for UI display.
- **KiloClaw pending-balance projection**: A narrower read-only estimate used by KiloClaw balance checks after threshold
  crossing. It does not reproduce full Kilo Pass issuance logic.
- **Scheduled change**: A Stripe-only pending tier or cadence change that takes effect at a future billing boundary.

## Overview

Kilo Pass exchanges a recurring payment for monthly base credits and a usage-triggered bonus. Stripe supports monthly
and yearly subscriptions. The mobile app does not expose native Kilo Pass purchases, restores, store management, or
links to the web console. Its Profile card and `/kilo-pass` route read `kiloPass.getState`: an account without a pass
shows that Kilo Pass is not available in the app; an active pass shows its tier and cadence, status, renewal or
paid-through date, current-period usage against the available credits, and the bonus credits for the period; a pass with
a terminal provider status shows the ended message. Neither surface has a control that buys, cancels, resumes, or
manages a pass. Native credit-pack purchases are unchanged.
The backend no longer verifies or completes Kilo Pass store purchases, reconciles their expiry, or applies their
notification lifecycle. Authenticated store notifications are recorded for deduplication and acknowledged without
subscription mutations, credits, refunds, or provider API calls. The notification endpoints remain for credit-pack
refunds and restorations; historical store subscriptions and purchase rows remain readable without a data migration.

Store subscription notifications, including Play renewals for blocked accounts, MUST be acknowledged and ignored.

A successful base-credit grant writes one threshold on the user row. When cumulative user usage reaches the effective
threshold, bonus logic acts on the selected effective active subscription. Monthly subscriptions use the tenure ramp
with welcome-promo overrides. Yearly subscriptions use a flat 50% monthly bonus.

### Current provider support

| Capability | Stripe | App Store | Google Play |
|---|---|---|---|
| Persisted provider representation | Yes | Yes | Yes |
| Web state reads | Yes | Historical rows only | Historical rows only |
| Monthly subscription entrypoint | Yes | Removed | Removed |
| Yearly subscription entrypoint | Yes | Not exposed | Not exposed |
| Verified purchase completion ingress | Invoice-paid webhook | Removed | Removed |
| Provider subscription notifications | Stripe events | Acknowledge and ignore | Acknowledge and ignore |
| Persisted store-expiry reconciliation | N/A | Removed; derive expiry on reads | Removed; derive expiry on reads |
| Duplicate-card gate | Yes | No | No |
| Scheduled tier/cadence changes | Yes | No | No |

## Rules

### Subscription Selection and Derived State

1. A user MAY hold more than one Kilo Pass subscription row over time. General web state reads and KiloClaw
   pending-balance reads MUST select one effective subscription before applying read-time derivations.
2. Effective subscription selection MUST rank persisted statuses in this order: `active` without pending cancellation;
   `active` with pending cancellation; `trialing`; `past_due`; `paused`; `incomplete`; ended provider statuses; then any
   remaining status.
3. Within one status priority, selection MUST prefer the most recent valid subscription start timestamp, falling back to
   the creation timestamp. Current selection does not apply an explicit identifier tiebreak when recency values match.
4. The web state read path MUST derive store expiration and open-pause state only after one row is selected. If that
   selected row becomes derived `canceled` or `paused`, the path MUST return that row without selecting a different
   subscription row.
5. KiloClaw pending-balance reads MUST apply the same persisted-row ranking and MUST derive an open pause after
   selection. That path does not derive store expiration.
6. Store subscription purchase completion MUST NOT be exposed. Historical rows MUST remain readable using the existing
   effective-subscription selector and expiry derivation.
7. Persisted subscription rows MUST contain one provider shape at a time: Stripe rows use matching provider and Stripe
   subscription identifiers; store rows use a provider subscription identifier and no Stripe subscription identifier.

### Base Credits and User-Global Threshold

8. A handled Stripe `invoice.paid` event MUST issue base credits equal to the tier's configured monthly price,
   independent of charged amount, tax, discount, or proration. A handled zero-dollar invoice still qualifies for base
   credits.
9. Store subscription notifications MUST NOT grant, claw back, or restore Kilo Pass credits. One-off credit-pack
   purchase, refund, and restoration handling MUST remain unchanged.
10. Stripe yearly subscriptions MUST receive an initial monthly base grant from invoice handling and later monthly base
    grants from the yearly monthly-base cron. The cron processes Stripe rows only.
11. Base credits for a subscription and issue month MUST be issued at most once through the normal issuance path.
12. A successful qualifying base grant MUST overwrite the user-global threshold with the lesser of cumulative user
    usage plus the configured monthly base amount and total acquired credits after the grant. This keeps the effective
    threshold reachable when the pre-grant balance is negative. The threshold belongs to the user, not to one
    subscription or issuance. A later qualifying base grant MAY replace an earlier threshold.

### Paid Base-Credit Expiry (approved target behavior)

These rules extend rules 8-12 and take effect only after `PAID_CREDIT_EXPIRATION_EFFECTIVE_AT` is set.

- A base grant issued under `one_year` terms MUST expire one calendar year (UTC) after its own issuance. February 29
  MUST clamp to February 28. Yearly cadence anchors each monthly allotment to its issuance, not to the annual payment.
- Terms MUST come from the subscription term captured at checkout or renewal, never from the setting at webhook or cron
  time. Annual terms paid before activation MUST keep legacy (non-expiring) base credits until renewal.
- Base credits from App Store and Google Play subscriptions MUST NOT expire. Store-billed Kilo Pass is being retired
  before activation, and its purchase flows never disclosed an expiry.
- Bonus, welcome-promo, and referral deadlines are unchanged by these rules.
- Credits with the earliest deadline MUST be consumed first; non-expiring credits last. Expiration alone MUST NOT trigger
  automatic top-up.
- Expiry writes MUST remain atomic when an owner's credit history exceeds the database parameter limit.
- Balance responses after reconciliation MUST use acquired credits and usage from the same refreshed state.
- Internal credit movements MUST NOT change reported paid principal, including movements of untracked legacy balances.
- Balance repair MUST preserve remaining lot exposure when it corrects cumulative usage.
- Positive repair adjustments MUST NOT create additional spendable lot exposure.

### Monthly Ramp and Welcome Promo

13. For monthly cadence, the default bonus percent for streak month `n` MUST be `min(40%, 5% + 5% * (n - 1))`.
    Bonus-decision paths MUST clamp streak to at least `1` before applying the ramp.
14. Yearly cadence MUST use a flat monthly bonus of 50% of the monthly price and MUST NOT use the monthly ramp or
    welcome-promo branch.
15. For eligible first-time monthly subscribers started strictly before `2026-10-09T00:00:00Z`, streak month 1 MUST use
    the 50% welcome bonus, month 2 MUST use the normal 10% ramp, and month 3 MUST use the normal 15% ramp.
    This includes subscriptions started before May 7, 2026; no two-month welcome-promo grandfathering remains.
16. Eligible first-time monthly subscriptions started at or after `2026-10-09T00:00:00Z` MUST receive 10% in month 1,
    the 50% welcome bonus in month 2, and the normal 15% ramp in month 3.
    The existing welcome cutoff MUST select this schedule without a persisted marker or a new activation date.
    Missing or invalid starts MUST retain the legacy month-1 welcome schedule.
    Non-first-time subscribers MUST always use the normal monthly ramp, regardless of subscription start.
17. From streak month 3 onward, and in any month where neither the welcome promo nor the eligible first-month
    10% override applies, monthly cadence MUST use the monthly ramp value.
    The first-month 10% override MUST use the same first-time and payment eligibility as the welcome promo.
18. New welcome-promo grants MUST use the `bonus` issuance-item kind with a 50% applied percent.
    `promo_first_month_50pct` remains a recognized legacy kind only.

### Stripe Welcome-Promo Settlement Decision

19. Stripe monthly invoice handling MUST store the initial welcome-promo reason only on the earliest issuance. The
    earliest issuance owns the decision even when its invoice has no positive settlement.
20. When the earliest handled monthly invoice has a positive settlement, the system MUST resolve the settled payment
    method and record `first_payment_fingerprint_claim`, `fingerprint_previously_claimed`, `missing_fingerprint`,
    `no_supported_fingerprint`, or `settlement_unresolved`.
21. When the earliest handled monthly invoice has no positive settlement, the system MUST record
    `no_positive_settlement`. That reason is final. A later positive monthly invoice with a resolvable supported reusable
    fingerprint MUST attempt the permanent fingerprint claim used by welcome-promo, referral, and duplicate-card rules,
    but MUST NOT replace the earliest issuance reason or run duplicate-card cancellation enforcement.
22. A stored `settlement_unresolved` reason MAY be replaced only when the earliest issuance itself is processed again
    with resolvable payment details. A later-period invoice MUST NOT replace the earliest issuance reason.
23. Non-null reasons other than `settlement_unresolved` MUST remain unchanged.
24. A Stripe welcome promo MUST apply only when the user is a first-time subscriber and the stored reason is
    `first_payment_fingerprint_claim`, `missing_fingerprint`, or `no_supported_fingerprint`.
25. `fingerprint_previously_claimed`, `no_positive_settlement`, and `settlement_unresolved` MUST disqualify the Stripe
    welcome promo.
26. A Stripe subscription with no stored reason MUST use first-time subscriber status alone as a legacy fallback.
27. A store subscription MUST use first-time subscriber status alone; store flows do not record a payment-fingerprint
    eligibility reason.
28. Welcome-promo fingerprint uniqueness MUST apply to the pair `(payment-method type, fingerprint)`. Concurrent claims
    for the same pair MUST resolve atomically so that one source invoice wins the claim. The same fingerprint under
    different supported payment-method types is not one shared claim.

### Usage-Triggered Bonus

29. Usage-triggered bonus logic MUST run only when cumulative user usage reaches the stored user-global threshold minus
    $1, clamped to zero.
30. At trigger time, bonus logic MUST select the effective subscription. If no subscription exists or selected derived
    state is not `active`, it MUST clear the threshold and grant nothing.
31. Monthly bonus logic MUST use the latest issuance by issue month. Yearly bonus logic MUST derive the current
    subscription-month from the next monthly issue cursor or subscription start and MAY create an issuance header on
    demand.
32. Bonus logic MUST clear the threshold and grant nothing when current issuance is absent, its base issuance item is
    absent, or any bonus-like issuance item already exists.
33. Normal issuance helpers MUST grant at most one bonus-like item per issuance across `bonus`, legacy
    `promo_first_month_50pct`, and `referral_bonus`. The database uniqueness constraint is per issuance and kind;
    cross-kind exclusivity is enforced by application paths.
34. Bonus grant and threshold clearing MUST occur within one transaction. If the grant throws, rollback MUST leave the
    threshold available for retry.
35. Because threshold storage and subscription selection are user-wide, trigger ownership MUST NOT be treated as
    permanently bound to the subscription whose base grant wrote the threshold.

### Credit Amounts and Rounding

36. Canonical bonus issuance and Kilo Pass state projections MUST compute bonus dollars by rounding the base amount to
    whole cents, multiplying by the bonus percent, and rounding the result to whole cents using round-half-up.
37. The KiloClaw pending-balance projection and scheduled-change renewal UI use narrower direct-multiplication
    calculations. They MUST NOT be treated as canonical bonus computations.

### KiloClaw Hosting Intent

1. A Kilo Pass checkout MAY carry an intent to activate KiloClaw hosting after
   purchase, but the Kilo Pass purchase and the hosting activation are
   independent decisions. Failure or expiry of hosting intent MUST NOT
   invalidate an otherwise valid Kilo Pass purchase.
2. Hosting intent MUST be stored in payment-provider checkout metadata and
   MUST include the selected KiloClaw plan, target instance, and intended
   KiloClaw price version. Callback and query-string values MAY support display
   or navigation but MUST NOT authorize hosting activation.
3. Before auto-activation, the server MUST retrieve and validate the completed
   Kilo Pass checkout, its verified hosting metadata, and the Stripe
   subscription creation timestamp. The browser MUST NOT be authoritative for
   plan, instance, price version, or confirmation time.
4. A pending Commit hosting intent is valid only when the Kilo Pass checkout
   completed before the KiloClaw Commit sales cutoff defined by
   `.specs/kiloclaw-billing.md`. A Kilo Pass purchase completed at or after the
   cutoff remains valid, but its Commit hosting intent MUST expire and the
   customer MUST be directed to activate Standard.
5. Standard hosting intent remains eligible after the Commit cutoff, subject
   to KiloClaw credit enrollment, balance sufficiency, and instance ownership
   rules.

### Projections and UI

Credit-expiration summaries MUST group positive remaining balances by expiration instant.
They MUST exclude non-expiring and exhausted blocks and show each group in chronological order.
Summaries MUST NOT label all dated credits as bonus credits.

38. The Kilo Pass state read path MUST keep actual issuance amounts and projected amounts separate. It MUST compute
    current-period and next-period projections from tier, cadence, streak, first-time-subscriber status, provider, and
    stored initial welcome-promo reason.
39. Current-period Kilo Pass state projection MUST use current streak. Next-period Kilo Pass state projection MUST use
    current streak plus one.
40. The latest current-period issuance MUST report the actual kind and amount of its bonus-like item. When that item has
    been issued, current-period UI and the available-credit total MUST use its actual amount rather than a projection.
41. Before a current-period bonus-like item is issued, UI MAY show the projected amount only when a normal `bonus` remains
    available to be issued. A `referral_bonus` MUST be labeled "Referral bonus". Existing bonus-like items MUST continue to
    suppress another bonus grant; these rules MUST NOT be read to permit double bonuses in one issuance.
42. Renewal UI without a scheduled change MUST display the server-projected next-period bonus as an unissued amount, using
    "up to" or equivalent wording. It MUST remain a next-period projection even when the current-period issuance has an
    actual bonus-like amount.
43. Renewal UI with a scheduled change MUST recompute bonus against the displayed refill's selected tier and cadence on
    the client. For monthly subscriptions it applies the target tier and cadence. For yearly subscriptions it applies
    target only when the scheduled effective instant matches the displayed refill instant. The result is a next-period
    projection, MUST use "up to" or equivalent wording, and MUST NOT be described as guaranteed equal to eventual issuance.
44. KiloClaw pending-balance projection MUST run only after effective threshold crossing and MUST return zero unless
    selected state is `active`. For monthly cadence it uses the monthly ramp only; for yearly cadence it uses flat 50%.
45. KiloClaw pending-balance projection does not inspect issuance headers, base issuance items, existing bonus-like
    items, first-time-subscriber status, subscription start, or welcome-promo reason. It MUST be treated as a read-only
    estimate, not an issuance-equivalent result.

### Streak Accounting

46. Monthly streak calculation MUST scan backward from current issue month through at most 36 calendar issue months. An
    issuance month increments streak. A month overlapping a pause event bridges the scan without incrementing streak.
    The first month with neither issuance nor pause stops the scan.
47. Pause months consume scan budget. Monthly streak MUST NOT be described as an unbounded lifetime tenure count.
48. Stripe monthly invoice handling MUST reset streak to `1` when previous persisted provider status was ended. Recovery
    from a non-ended transitional status such as `past_due` does not, by itself, reset streak.
49. Historical store streak values and issuance rows MUST remain unchanged; store notifications no longer recompute them.
50. Stripe yearly invoice handling MUST store streak `0` and track the next monthly issue cursor instead.

### Duplicate-Card Gate

Rules 51-55 protect against rapid cross-account reuse of a recently first-used card. Allowed purchases do not restart the
24-hour restriction.

51. A first paid monthly or yearly Stripe subscription purchase MUST be checked after payment and before the purchaser
    receives Kilo Pass credits or other purchase benefits. Renewals, zero-value starts, later payments for the same
    subscription, non-card payments, and store-provider purchases MUST NOT be blocked. A later positive monthly payment
    remains subject to Rule 21 and MAY make its payment instrument count as previously used in future monthly
    welcome-promo and referral eligibility decisions.
52. Duplicate-card and monthly welcome-promo or referral decisions for the same purchase MUST be based on the same paid
    card settlement. The purchase MUST be allowed when that settlement does not identify exactly one paid card. A provider
    lookup failure MUST produce `settlement_unresolved` when a monthly welcome-promo decision is required. Unexpected
    evidence or attribution failures MUST be reported.
53. The first eligible purchase made with a card MUST establish that purchaser as the first claimant and MUST be allowed.
    A different user MUST be blocked only when the first use was less than 24 hours earlier. The first claimant and first-use
    time MUST NOT change. Same-user purchases and different-user purchases at or after 24 hours MUST be allowed, regardless
    of subscription status, cancellation, card attachment, or later allowed purchases. A card first used for a yearly
    purchase MUST count as previously used in later monthly welcome-promo and referral decisions, while the yearly
    purchase itself remains ineligible for those benefits. If the first claimant cannot be determined reliably, the
    purchase MUST be allowed and the failure MUST be reported.
54. Concurrent eligible purchases using the same card MUST produce one first claimant. Retried processing MUST preserve the
    original blocked or allowed outcome, including after the 24-hour restriction expires or card evidence becomes
    unavailable. A blocked outcome MUST take precedence over an allowed outcome. If no prior outcome can be established,
    the purchase MUST receive the standard duplicate-card decision. Conflicting purchaser, subscription, or payment
    identity MUST abort processing rather than trigger a new decision.
55. A blocked purchase or retry MUST create no Kilo Pass issuance, credits, referral conversion, referral reward, or
    affiliate sale. The Kilo Pass subscription MUST remain canceled, and the purchaser MUST receive the permanent
    `kilo_pass_duplicate_card` block unless another block reason already exists. The system MUST attempt to cancel the
    Stripe subscription, refund the settled payment, and send a cancellation email that reveals neither the 24-hour
    restriction nor the matched claimant. Missing refund evidence or provider failure MUST be reported but MUST NOT
    reverse the block or grant benefits. Duplicate-card audit evidence, errors, logs, email, and operational context MUST
    NOT contain the raw card fingerprint.
    A concurrent cancellation conflict MUST count as success only after Stripe confirms the exact subscription has ended.

### Scheduled Changes (Stripe)

56. Scheduled tier and cadence changes MUST be Stripe-only. A Stripe subscription MUST have at most one active
    non-deleted scheduled-change row. Creating a replacement MUST release the existing tracked schedule first.
57. Downgrades, cadence changes, and monthly tier upgrades MUST take effect at current billing-cycle end. A yearly tier
    upgrade MUST take effect at the next monthly issue instant.
58. When a yearly subscription upgrades tier, invoice handling SHOULD issue remaining prior-tier base credits for
    unelapsed months of the prepaid year. The normal path derives elapsed months from the prior paid yearly invoice.
    The lookup MUST identify the matching yearly product line, ignoring fees and prorations that precede it.
    If the embedded line list is incomplete, the lookup MUST read the provider's remaining pages.
    Without a matching prior period, the fallback MUST NOT grant unproven remaining credits.
59. Tracked schedule release MUST soft-delete the row before Stripe release. If Stripe release fails, it MUST restore
    the row, append a failed audit entry, and rethrow.
60. If scheduled-change creation fails after Stripe schedule creation, cleanup MUST attempt to release the new provider
    schedule. When missing-row cleanup release itself fails, that cleanup error MAY mask the original creation error and
    no failed cleanup audit is guaranteed.
61. Successful missing-row cleanup release MUST append a success audit entry. Current behavior MUST NOT be described as
    preserving the original error under every cleanup failure.
78. A scheduled change MUST NOT be created while a Stripe subscription has pending cancellation. A subscription set to
    cancel at period end ends instead of switching plans, so the user MUST resume the subscription before changing plans.
    The server MUST reject the request before any provider mutation and tell the user to resume first, and the UI MUST
    disable plan selection and explain why. A rejected request MUST NOT alter the pending cancellation. Subscriptions
    whose status is not `active` remain ineligible.
79. Cancelling a subscription MUST release its tracked scheduled change first, so a cancellation and a scheduled change
    never coexist. Resuming a cancelled subscription does not recreate a released change.
80. For each yearly monthly-base step, the cron MUST find the latest yearly-to-yearly upgrade on the Stripe subscription
    effective at or before the step's due time. The target tier MUST cost more than the source tier. A change qualifies
    if `deleted_at` is null or is at or after `effective_at`; a pre-effective cancellation or replacement does not qualify.
    For a qualifying upgrade, the cron MUST hold the step until a successful invoice audit records payment for the
    target yearly tier and a billed term starting at or after the upgrade. The audit MUST reference a Stripe-invoice
    header in the upgrade's UTC issue month or later. A different invoice, such as a renewal, MAY own that header. For a
    legacy audit without the term start field, the cron MAY accept the header's own invoice if the recorded Stripe
    price proves the target yearly tier and the audit was written at or after the upgrade took effect.
    A hold MUST NOT create a header or issue credit, and MUST NOT move that step's cursor. The cron MUST log
    `kilo_pass_yearly_base_held` and audit the hold as `yearly_upgrade_not_paid`.
    It MUST alert after 24 hours. The hold audit and alert are deduplicated per issue month on a best-effort basis;
    overlapping runs can produce duplicates. An unpaid upgrade can hold all remaining monthly base credits for the year.
81. A paid Stripe invoice owns the issuance month it pays. When the yearly cron or a usage bonus already created a
    cron-sourced header for that month, the invoice MUST claim that header as invoice-sourced and record its invoice
    ID, unless the invoice already owns another header.

### Pause, Cancellation, and Store Expiry

62. An open pause event MUST derive the selected web state as `paused`, even when persisted provider status remains
    `active`. Derived pause MUST suppress active-only usage-triggered bonus issuance.
63. Paused profile and Subscription Center surfaces MUST suppress renewal rows. They continue to render current-period
    usage and bonus progress.
64. A pending cancellation MUST remain active until period end. UI MUST communicate active-until date. When pause and
    pending cancellation overlap, current renewal-row UI gives active-until display precedence.
65. On the web read path, a selected store subscription whose latest purchase expired at or before now MUST be returned
    as derived `canceled`, even if provider end notification was not received.
66. Store-expiry reconciliation MUST NOT run or persist cancellation. Store notifications MUST be acknowledged and
    ignored, including purchases, renewals, expiry, cancellation, refund, revocation, and refund reversal.

### Bonus Expiry

67. Monthly bonus expiry MUST be derived, when possible, by anchoring issue month to subscription start and advancing by
    whole months.
68. Yearly bonus expiry MUST use the current next-monthly-issue cursor when present and valid.
69. Missing or invalid issuance, subscription, monthly start timestamp, issue month, or yearly cursor MUST produce
    nullable expiry. Bonus grant proceeds without expiry when expiry cannot be derived.
70. Monthly expiry MUST be treated as a subscription-start-anchor approximation, not a provider-confirmed
    billing-boundary value.

### Audit Scope

71. Audit logging MUST be described per path, not as a universal durable ledger guarantee.
72. Stripe invoice-paid mutations and their normal audit entries MUST run in one transaction. On failure, handler MUST
    attempt a separate failed audit write after rollback and report audit-write failure operationally.
73. Yearly monthly-base cron MUST append run and subscription audit entries. A per-subscription issuance failure MUST
    append a failed audit entry and rethrow.
74. Ignored store subscription notifications MUST retain store-event deduplication records but MUST NOT append
    subscription lifecycle audit entries or change historical subscription rows.
75. Duplicate-card blocking MUST commit before provider enforcement and remain authoritative replay evidence. The block
    audit MUST identify the matched first fingerprint claim and fingerprint digest without recording the raw fingerprint.
    Cancellation and refund outcomes MUST be recorded separately in audit payloads. Cancellation failure MUST throw for
    webhook retry; refund failure MUST remain observable without reversing the block or granting credits.
76. Repeated base or bonus issuance handled by normal issuance helpers MUST append skipped-idempotent audit entries.
    Usage-triggered prechecks that find an existing bonus-like item return without an equivalent skipped-idempotent audit entry.
77. Usage-triggered bonus call sites do not share one failure-audit wrapper. Some callers append a failed audit entry,
    while others log or propagate the error only.

## Error Handling

1. When a recognizable Kilo Pass Stripe invoice has no resolvable subscription reference or metadata, invoice handling
   MUST throw. The transaction MUST roll back and the handler MUST attempt one failed audit write outside the
   transaction. An invoice with neither recognized Kilo Pass price nor Kilo Pass metadata is ignored because it cannot
   be classified as Kilo Pass.
2. Normal base issuance MUST abort when an idempotent top-up conflict has no matching credit transaction. Persisted
   issuance items cannot reference a missing credit transaction.
3. Bonus issuance MUST throw when promotional-credit grant fails. Because threshold clearing occurs later in the same
   transaction, rollback MUST leave threshold available for retry.
4. Threshold-trigger handling MUST clear threshold and return without issuing when selected subscription is absent or
   non-active, current issuance is absent, base item is absent, or bonus-like item already exists.
5. Duplicate-card provider cancellation and refund failures, and a missing refundable settlement identifier, MUST NOT
   reverse the database-side block or permit credits. Cancellation failure MUST abort webhook acknowledgement so Stripe
   retries. Cancellation and refund outcomes MUST be persisted in existing audit records; refund failure remains nonfatal.
6. Missing or unsupported duplicate-card evidence and missing first-claimant attribution MUST fail open as described in
   Rules 52-54. Provider lookup failures, multiple paid settlements, and missing first-claimant attribution MUST be
   reported operationally but MUST NOT abort normal invoice processing. Matching blocked-audit or committed-issuance
   attribution conflicts MUST throw and roll back invoice handling. Replay authority MUST NOT be overridden by a later
   fail-open condition.
7. Tracked scheduled-change release failure MUST restore active row, append failed audit, and throw. Missing-row cleanup
   release failure MAY throw without audit and MAY mask originating schedule-creation error.
8. Audit logging MUST NOT be treated as universally independent of business transaction rollback.

## Not Yet Implemented

The following behavior or stronger guarantees are not implemented by current code:

1. Deterministic identifier tiebreak for equal-recency subscription rows.
2. Effective-subscription reselection after late-derived pause or store expiration.
5. Dedicated durable workflow state for duplicate-card cancellation or refund partial failures beyond existing audits and
   Stripe idempotency keys.
6. One canonical projection path that matches issuance eligibility, existing bonus-like item checks, scheduled-change
   target behavior, and stored Stripe promo reason across every consumer.
7. Unbounded or explicitly durable streak accounting beyond the 36-month scan cap.
9. Guaranteed expiry for every granted bonus credit.
10. Independent durable audit recording for every failed provider or issuance operation.
11. Atomic prevention of concurrent or repeated active Kilo Pass purchases by the same user. Duplicate-card Rules 51-55
    intentionally exclude same-user purchases.

## Adjacent Spec Compatibility

The Kilo Pass implementation treats `unpaid` as an ended provider status. The Subscription Center currently treats Kilo
Pass `unpaid` as a visible non-terminal warning state. This produces different profile and Subscription Center
presentation behavior and should be resolved before the adjacent specs are treated as one unified lifecycle contract.

The first-fingerprint-claim cooldown reuses the permanent welcome-promo claim governed by `.specs/impact-referrals.md`.
Passing the cancellation cooldown after 24 hours does not make a previously claimed fingerprint eligible for a welcome
promo or Kilo Pass referral conversion.

## Changelog

### 2026-12-03 -- Yearly cron holds unpaid upgrades

- The yearly monthly-base cron holds effective yearly upgrades until a paid invoice proves the target tier and billed
  term (Rule 80). A same-month renewal does not settle the upgrade. It leaves credits, issuance, and the cursor
  unchanged during a hold. Audit and 24-hour alert deduplication is best effort under overlap.
- A paid invoice claims a cron-sourced header for its month (Rule 81). A data migration claims the headers that
  earlier paid invoices reused.

### 2026-11-09 -- Store subscription backend retirement

- Removed App Store and Play Kilo Pass catalogs, verification, completion, and expiry reconciliation.
- Store subscription notifications are acknowledged and ignored, while credit-pack refund and restoration paths remain.
- Shared Apple receipt decoding remains in the store SDK for credit-pack verification; subscription-only verifiers are removed.
- Retained historical store data, expiry-derived reads, provider-management guards, and Stripe Kilo Pass.

### 2026-10-13 -- First-month bonus increase

- Reused the existing October 9 welcome cutoff for the first-month increase.
- Eligible first-time starts at or after the cutoff receive 10%, 50%, then 15%.
- Earlier starts, returning-subscriber bonuses, yearly bonuses, payment eligibility, and usage unlock remain unchanged.
- Removed the proposed schedule marker, migration, and new activation date.

### 2026-10-12 -- Plan changes during pending cancellation

- Plan changes are rejected while a Stripe Kilo Pass has pending cancellation; the user resumes the subscription first
  (Rules 78-79). This avoids withdrawing a cancellation and then having to restore it if the change fails partway.
### 2026-10-08 -- Timestamp-based monthly welcome bonus cutoff

- Eligible first-time monthly starts strictly before October 9, 2026 at midnight UTC receive 50%, 10%, then 15%.
- Starts at or after the cutoff receive 5%, 50%, then 15%; returning subscribers always use the normal ramp.
- Removed the stored schedule flag and its unshipped migration; subscription start is the only schedule authority.
- Removed the former pre-May-7 two-month welcome bonus, while keeping missing/invalid starts on the month-1 schedule.
- Kept the regular monthly ramp, yearly bonuses, payment eligibility, and usage unlock unchanged.
- Updated subscription offers, ramp previews, and KiloClaw upsells to show the new schedule.
- Kept yearly upsell text at 50% every month and limited welcome callouts to the applicable promo window.
- Kept the selected welcome month in ramp totals after the welcome callout disappears.
- Pending referral rewards skip the welcome-month issuance and apply to the next eligible issuance
  (`.specs/impact-referrals.md` Rule 123).
### 2026-06-08 -- Yearly duplicate-card enforcement

- First paid yearly purchases are now subject to the same 24-hour cross-account card-reuse restriction as first paid
  monthly purchases.
- A payment instrument used for a first paid yearly purchase counts as previously used in future monthly welcome-promo and
  referral decisions, while yearly purchases remain ineligible for those benefits.

### 2026-06-05 -- First-fingerprint-claim cooldown implementation

- Replaced the rolling accepted-purchase window with a 24-hour cooldown anchored to the permanent first exact
  card fingerprint claim.
- Limited cancellation enforcement to rapid cross-user reuse on positive initial Stripe monthly invoices. Allowed later
  purchases do not refresh the first claim, and previously claimed fingerprints remain ineligible for welcome promos and
  Kilo Pass referral conversions.
- Defined blocked-audit and committed-issuance replay authority while preserving exact-settlement resolution,
  fail-open evidence handling, and the existing duplicate cancellation outcome.

### 2026-06-05 -- Verified KiloClaw hosting intent

- Defined server-verified checkout metadata and completion time as KiloClaw hosting activation authority.
- Kept completed Kilo Pass purchases valid when post-cutoff Commit hosting intent expires.

### 2026-06-01 -- Initial spec

- Created retrospectively from current implementation behavior in the Kilo Pass libraries
  (`apps/web/src/lib/kilo-pass/*`), the `kiloPass` tRPC router, the shared bonus-projection utilities
  (`packages/worker-utils/src/kilo-pass-bonus-projection.ts`), and the Kilo Pass enums in
  `packages/db/src/schema-types.ts`.
- Related specs: `.specs/subscription-center.md` (Kilo Pass as a Subscription Center surface),
  `.specs/impact-referrals.md` (Kilo Pass referral bonuses), `.specs/stripe-early-fraud-warnings.md`, and
  `.specs/kiloclaw-billing.md` (shared billing platform).
