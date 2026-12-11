# Coding Plans

The key words "MUST", "MUST NOT", "REQUIRED", "SHALL", "SHALL NOT", "SHOULD", "SHOULD NOT", "RECOMMENDED", "NOT RECOMMENDED", "MAY", and "OPTIONAL" in this document are to be interpreted as described in BCP 14 [RFC 2119] [RFC 8174] when, and only when, they appear in capitalized form.

---

## Definitions

**Coding Plan** - A recurring subscription product that grants a user access through Kilo to an upstream provider plan by installing its issued credential in the user's existing personal BYOK provider slot.

**Plan Catalog** - The set of Coding Plan offerings enabled by Kilo. The catalog is controlled by trusted application configuration and may contain one or more offerings.

**Plan ID** - A stable identifier for a purchasable Coding Plan offering. A Plan ID is distinct from the upstream provider or routing identifier used to execute API traffic.

**Upstream Plan ID** - The provider-issued identifier paired with a Managed Plan Credential and used by support to deprovision that provider plan. It is operational metadata, not the Kilo Plan ID.

**Managed Plan Credential** - An upstream API key acquired or provisioned by Kilo for a Coding Plan. Kilo manages its assignment and revocation. It is paired with an Upstream Plan ID and is not exposed to the subscriber after it is installed in BYOK.

**Provider Management Credential** - A server-only credential controlled by Kilo for calling an upstream provider control-plane API. It authorizes management operations such as resolving a Coding Plan seat or reading its quota and MUST NOT be exposed to subscribers or used as an inference credential.

**Upstream Usage ID** - A provider-issued identifier that ties an assigned inventory credential to the quota subject used by an upstream usage API. For BytePlus Coding Plans, this is the resolved `SeatID` and is distinct from the supplied upstream username.

**Installed BYOK Configuration** - A read-only personal BYOK entry that Kilo populates with a Managed Plan Credential. It identifies the subscriber's Coding Plan as its origin, may be tested without changing its configuration, and is deleted by Kilo at Effective Cancellation. A subscriber **MUST NOT** update, enable, disable, or delete it through ordinary BYOK operations.

**Availability Notification Intent** - A user's plan-scoped request to be notified when a sold-out Coding Plan has capacity again. It is not a reservation, purchase, subscription, or entitlement.

**Manual Revocation Work Item** - Durable inventory remediation state requiring authorized support staff to deprovision an issued provider plan using its stored Upstream Plan ID through the provider admin process and record its outcome in Kilo. The initial pilot represents this work on the inventory row and does not require a separate remediation audit-event history. Automated provider-side revocation is not part of the initial release.

**Kilo Credits** - The unit of account used for Coding Plan billing. The pricing layer manages conversion to internal microdollar accounting; user-facing surfaces display `Credits` as the payment source and charged amounts in USD.

**Upstream Provider** — An external API vendor whose plan access is offered through Kilo.

**Obfuscated Identity** — An irreversible, per-provider cryptographic hash of a user's internal identifier, used when Kilo must identify a subscriber to an upstream provider without sending personally identifiable information.

**Effective Cancellation** — The time when a Coding Plan ceases to provide access. For a user-requested cancellation, this is the end of the already-paid billing period. For account deletion or an immediate administrative termination, this is immediate.

---

## 1. Plan catalog

1.1. The system **MUST** present the configured Plan Catalog within app.kilo.ai. The catalog **MAY** contain a single offering.

1.2. Each catalog entry **MUST** have a stable Plan ID and **MUST** display its provider name, plan name, recurring USD price, billing period, and payment source. Coding Plans paid from a user's credit balance **MUST** identify `Credits` as their payment source.

1.3. Kilo's backend **MUST** be the source of truth for the set of available Coding Plans and their pricing. A change to enabled offerings or price **MUST** be deployed through controlled application configuration or code review.

1.4. A Plan ID **MUST NOT** be treated as the upstream provider identity. Multiple future plans from one upstream provider **MAY** coexist without extending or replacing one another unless their product rules explicitly state otherwise.

1.5. MiniMax Token Plan Plus, Token Plan Max, and Token Plan Ultra are no longer supported and are being removed from the Plan Catalog. The system **MUST NOT** create a new MiniMax subscription or accept a new MiniMax Availability Notification Intent; customer-facing catalog and purchase surfaces **MUST NOT** offer these plans for a new purchase. A live MiniMax subscription created before closure **MAY** continue under its existing terms while removal is in progress. Plan pricing, naming, and provider ID data for these plans **MAY** remain resolvable for existing subscribers and administrative inventory and remediation surfaces until removal is complete. Any MiniMax token offering that remains resolvable **MUST** continue to share the ordinary MiniMax BYOK provider ID, `minimax`.

1.6. The catalog **MUST** contain BytePlus Enterprise Coding Plan Lite with Plan ID `byteplus-coding-plan-team-lite`, provider ID `byteplus-coding`, a price of $20 in Kilo Credits, and a 30-day billing period. Its displayed limits **MUST** be described as approximately 1,900 requests every 5 hours, 12,000 requests per week, and 24,000 requests per subscription period. The plan's supported model IDs are `dola-seed-2.0-pro`, `dola-seed-2.0-lite`, `dola-seed-2.0-code`, `glm-5.2`, `glm-5.3-flash`, `deepseek-v4-flash`, `deepseek-v4-pro`, and `deepseek-v4.1-flash`. Upstream Auto, Kimi-K2-Thinking, and GLM-4.7 **MUST NOT** be exposed.

1.7. The catalog **MUST** contain BytePlus Enterprise Coding Plan Pro with Plan ID `byteplus-coding-plan-team-pro`, provider ID `byteplus-coding`, a price of $100 in Kilo Credits, and a 30-day billing period. Its displayed limits **MUST** be described as approximately 9,500 requests every 5 hours, 60,000 requests per week, and 120,000 requests per subscription period. Pro **MUST** support exactly the same model IDs as Lite and **MUST NOT** expose Upstream Auto, Kimi-K2-Thinking, or GLM-4.7.

1.8. When no assignable Managed Plan Credential exists for an offering, customer-facing catalog responses **MUST** identify the offering as sold out without exposing credential counts or credential metadata.

1.9. BytePlus Enterprise Coding Plan Lite and Pro catalog feature copy **MUST** include `Zero Data Retention: does not retain prompts or train on your data`.

## 2. Subscription and billing

2.1. Users **MUST** be able to purchase a Coding Plan using Kilo Credits through Kilo. The system **MUST NOT** redirect a user to an upstream provider to subscribe.

2.2. The system **MUST** allow at most one live Coding Plan subscription for a given user and provider ID. A subscription with `active` or `past_due` status, including an active subscription pending cancellation at period end, is live. A terminal subscription **MUST NOT** prevent a later new subscription to the same provider ID.

2.3. Each purchase request **MUST** include an idempotency key scoped to the user and Plan ID. Retrying a successfully processed request with the same idempotency key **MUST** return the original outcome and **MUST NOT** create an additional billing period, charge, or credential assignment.

2.4. The initial release **MUST NOT** sell an additional prepaid period for a live subscription. A successful idempotent retry **MUST** return the existing purchase result; all other purchase attempts for the same provider ID while a subscription is `active` or `past_due` **MUST** be rejected. Later-period billing occurs only through recurring renewal in the initial release.

2.5. The system **MUST** atomically perform initial activation: verify that the user's personal provider slot is unoccupied, debit sufficient Kilo Credits using a guarded balance operation, claim an available Managed Plan Credential, create the Installed BYOK Configuration, record the charged term, and create the active subscription. If any step fails, none of those effects **MUST** commit.

2.6. A failed initial activation **MUST NOT** commit a debit that later needs a compensating refund. The user **MUST** receive an error that indicates whether the failure was insufficient credits or unavailable plan capacity without exposing credential material.

2.7. Each charged term **MUST** snapshot the plan price and billing period applied to it. A later catalog price change **MUST NOT** retroactively alter a paid term.

## 3. Customer relationship and managed access

3.1. Kilo **MUST** manage the subscriber's account relationship, subscription status, and Kilo Credit billing. Kilo **MUST NOT** send a subscriber's email address, name, password, or other personally identifiable account data to an upstream provider.

3.2. When an upstream operation needs subscriber attribution, Kilo **MUST** use only an Obfuscated Identity unless another non-PII identifier is required by an approved provider contract.

3.3. A Managed Plan Credential remains controlled by Kilo for inventory and revocation. A subscriber **MUST NOT** receive its raw value through application UI or API responses in the initial release.

3.4. On activation, Kilo **MUST** configure an Installed BYOK Configuration in the ordinary personal provider slot so eligible traffic can use the plan through the Kilo Gateway. Activation **MUST** fail without charge or assignment if that provider slot is occupied, including by a disabled key.

3.5. An Installed BYOK Configuration **MUST** remain read-only while it contains Kilo's issued credential. User-facing BYOK surfaces **MUST** identify its Coding Plan origin and **MUST NOT** offer update, enable/disable, or delete controls. The corresponding API operations **MUST** reject attempts to mutate it. Non-mutating credential testing **MAY** remain available. The surface **MUST** direct users who want the configuration removed to cancel the plan in the Subscription Center, which removes it at Effective Cancellation.

3.6. Cloud **MAY** query current Upstream Provider quota for an authenticated owner of an active or `past_due` Coding Plan by either using the retained assigned Managed Plan Credential directly or using a scoped Provider Management Credential with the assigned inventory row's Upstream Usage ID. Decryption and provider access **MUST** remain server-side. Managed Plan Credentials, Provider Management Credentials, inventory identity, Upstream Plan IDs, Upstream Usage IDs, fingerprints, ciphertext, usernames, and authorization metadata **MUST NOT** leave Cloud, except for the stored upstream identifier that authorized administrative remediation surfaces **MAY** display under 4.2 and 4.8. Cloud **MUST** normalize provider quota into subscription-owned quota windows before returning it to Kilo clients; provider-native fields, status codes, and display labels **MUST NOT** cross that boundary.

## 4. Credential provisioning and inventory

4.1. Kilo **MUST** acquire or provision Managed Plan Credentials before accepting a purchase that depends on them. For an offering initially provisioned by operator upload, only authorized administrative tooling **MAY** insert credentials into inventory.

4.2. Available and assigned credentials **MUST** be encrypted at rest. Raw credentials **MUST NOT** appear in logs, analytics, error messages, customer responses, ordinary BYOK responses, or administrative inventory and remediation responses. Authorized administrative remediation surfaces **MAY** display the stored upstream identifier needed to revoke or map issued provider access: the Upstream Plan ID for MiniMax and the assigned username for BytePlus.

4.3. Inventory **MUST** distinguish at least these credential lifecycle states: available, assigned, revocation pending, revoked, and revocation failed.

4.4. An available credential **MUST** be assigned at most once. Once assigned, it **MUST NOT** return to available inventory, including after cancellation, failed revocation, user deletion, or a later re-subscription.

4.5. A new subscription **MUST** be confirmed active only after an available credential is claimed and its Installed BYOK Configuration has been created within Kilo.

4.6. When no available credential exists for the requested plan, activation **MUST** fail without debiting credits or creating a subscription.

4.7. Kilo **MUST** retain the Upstream Plan ID and non-secret assignment and revocation disposition evidence on inventory records for the required operational and compliance retention period. When an issued credential enters manual revocation remediation, Kilo **MUST** remove retained encrypted credential material because support deprovisions it using the Upstream Plan ID. After the applicable retention period, terminal credential records **MAY** be deleted without deleting billing history.

4.8. Administrative upload tooling **MUST** accept each issued MiniMax or BytePlus credential with its provider-specific upstream identifier, using the `<api key>::<upstream identifier>` input format or an equivalent structured input, and **MUST** persist the identifier on the inventory record without treating it as the Kilo Plan ID. For MiniMax, the second value is the Upstream Plan ID. For BytePlus, it is the assigned provider username used to resolve and verify the seat; it is not a subscriber name or email address. The stored identifier **MUST** be surfaced in authorized administrative remediation and queue responses so staff can map the inventory item to the provider-side seat.

4.9. Administrative upload tooling **MUST** prevent accidental duplicate credential assignment without exposing raw credential values in list responses, for example through a secure, non-reversible fingerprint comparison.

4.10. Before a credential becomes `available` inventory, administrative upload tooling **MUST** validate it through the selected provider's approved ordinary routing and test model. BytePlus credentials **MUST** be validated through the ordinary direct `byteplus-coding` provider with `dola-seed-2.0-lite`. An invalid or incompatible credential **MUST NOT** become assignable inventory.

## 5. Subscription lifecycle

5.1. A Coding Plan with successful activation enters `active` state and remains billable until its paid period ends or it is terminated immediately under this section.

5.2. When a user requests cancellation, the subscription **MUST** stop renewing and **MUST** remain paid through the end of its current period. On the first billing lifecycle sweep processing the subscription at or after Effective Cancellation, Kilo **MUST** delete its Installed BYOK Configuration only if that configuration is still linked and Kilo-installed, and **MUST** create a Manual Revocation Work Item for the originally issued credential. Kilo **MUST NOT** delete a separate user-created provider key.

5.3. An uninterrupted successful renewal **MUST** extend paid access using the existing assigned credential. The system **MUST** debit the snapshotted renewal price atomically with recording the new charged term.

5.4. If a subscription reaches renewal without sufficient Kilo Credits and the user has not enabled applicable auto-top-up, the next billing lifecycle sweep **MUST** terminate it, delete only a still-linked Installed BYOK Configuration, and create a Manual Revocation Work Item for the issued credential.

5.5. If a subscription reaches renewal without sufficient Kilo Credits and the user has enabled applicable auto-top-up, the system **MUST** trigger no more than one auto-top-up attempt for that due term, move the subscription to `past_due`, and allow payment recovery for a grace period calculated as no more than 24 hours from the due time.

5.6. During the `past_due` recovery period, arrival of sufficient credits before the stored grace deadline **MUST** allow one atomic renewal debit and restore `active` status. If renewal cannot be funded by that deadline, the next billing lifecycle sweep **MUST** terminate the subscription, delete only a still-linked Installed BYOK Configuration, and create a Manual Revocation Work Item for the issued credential.

5.7. A user-requested cancellation **MUST NOT** trigger auto-top-up.

5.8. When a user account is deleted, Kilo **MUST** immediately terminate any Coding Plan subscription, delete the user's BYOK configurations and Availability Notification Intents under the general deletion policy, create a Manual Revocation Work Item for each issued credential, and anonymize subscriber linkage in retained credential disposition records. Account deletion **MUST NOT** wait until the end of a prepaid period. Subscription and charged-term history **MAY** remain associated with the platform's anonymized user record when required for financial or compliance retention.

5.9. Manual upstream revocation **MUST** be completed by authorized support through the relevant provider process using the stored Upstream Plan ID, and its outcome **MUST** be recorded on the inventory item in Kilo. Pending and failed work **MUST** remain visible in the admin console for remediation. Kilo **MUST** keep the Coding Plan terminated while revocation is pending or failed. An issued credential awaiting or failing revocation **MUST NOT** be reassigned; a separate user-managed provider key **MUST NOT** be removed because of revocation work.

5.10. The initial pilot **MAY** leave an unchanged Kilo-installed BYOK configuration routable between its paid-period or grace deadline and the next scheduled billing lifecycle sweep. Once that sweep processes termination, local Kilo-installed access **MUST** be deleted regardless of whether manual upstream revocation is complete.

## 6. Traffic routing

6.1. Coding Plan setup **MUST** route through the Kilo Gateway using the existing ordinary personal BYOK provider identity. MiniMax uses `minimax`; BytePlus uses `byteplus-coding`. The initial release **MUST NOT** expose saved raw credential values through Kilo UI or API responses.

6.2. The system **MUST NOT** add a Coding Plan-specific provider or model-routing namespace. Kilo-installed keys **MUST** use ordinary BYOK routing and model availability for their provider.

6.3. Purchase **MUST** reject an occupied personal BYOK slot for the selected provider before a charge or issued credential assignment commits, including when the existing key is disabled. Once subscribed, the Installed BYOK Configuration **MUST** remain read-only until Kilo removes it at Effective Cancellation.

6.4. Kilo Auto (`kilo-auto/efficient`) **MUST** route Coding Plan users through ordinary Kilo Auto routing without preferring an active Coding Plan's provider or model. Coding Plan models **MUST** remain directly selectable through their ordinary personal BYOK provider identity.

6.5. Current routing state **MUST** be reported separately from subscription and provider-quota state. A quota request MAY either use the assigned Managed Plan Credential directly, as MiniMax does, or use a scoped Provider Management Credential together with the assigned inventory row's Upstream Usage ID, as BytePlus requires. The assigned row, owner, plan, provider, and live subscription status **MUST** be verified server-side for every request. Quota authorization **MUST NOT** use the Installed BYOK Configuration, a subscriber-supplied provider or plan value, or a BytePlus inference API key when the control-plane path is required.

## 7. User-facing behavior

7.1. Users **MUST** be able to view catalog offerings, purchase a Coding Plan, view their subscription status and paid-period dates, and request cancellation from Kilo surfaces.

7.2. Coding Plan surfaces **MUST** display recurring prices and charged-term amounts in USD regardless of payment source. Kilo Credits are valued one-to-one with USD for display. Surfaces **MUST** identify `Credits` as the payment source for credit-funded subscriptions and **MUST NOT** expose internal microdollars.

7.3. The BYOK surface **MUST** identify an Installed BYOK Configuration as managed by the subscriber's provider Coding Plan and read-only. It **MUST NOT** offer update, enable/disable, delete, saved raw-key view, or copy controls. Non-mutating credential testing **MAY** remain available. The surface **MUST** direct users to the Subscription Center to cancel the plan and remove the configuration at Effective Cancellation.

7.4. Purchase messaging **MUST** state that Kilo configures the selected provider in BYOK and **MUST** tell users with an existing user-managed key for that provider to delete it before subscribing. Cancellation messaging **MUST** state when billing ends, that Kilo deletes only its unchanged installed configuration, and that Kilo revokes its issued credential when plan access ends.

7.5. A `past_due` subscription **MUST** communicate its grace deadline with date and local time, the consequence of unsuccessful payment recovery, and that a separate user-created provider BYOK key is not deleted by Coding Plan termination.

7.6. A sold-out offering **MUST** display its unavailable state and **MUST** offer an authenticated user a way to record an Availability Notification Intent. Recording the same intent again **MUST** be idempotent, **MUST NOT** reserve capacity or initiate billing, and **MUST** show the saved intent state. A successful activation **MUST** clear the activated user's intent for that Plan ID.

7.7. Authenticated Kilo clients **MAY** reuse Cloud's current personal billing and Coding Plan data to present current plans, routing state, and current provider quota. A current quota response **MUST** identify the purchased subscription, Kilo Plan ID and name, provider ID and name, and that subscription's own ordered set of quota windows. Each window **MUST** have a stable semantic ID, remaining percentage, reset timestamp, and positive semantic period. Ended plans, charged-term history, invoices, and billing history **MUST** remain in the Subscription Center rather than the current-plan response.

## 8. Security and observability

8.1. Logs and monitoring **MUST NOT** contain raw Managed Plan Credentials, credential-bearing authorization headers, provider-management secrets, or unfiltered provider/SDK key-test error content.

8.2. General administrative credential inventory responses **MUST** return non-secret status and remediation metadata only. For a `revocation_pending` or `revocation_failed` item, the manual-revocation admin console **MAY** display its MiniMax Upstream Plan ID or its assigned BytePlus username to authorized staff so they can deprovision the issued provider access or map the inventory item to the provider-side seat. Raw credential values **MUST NOT** be returned by queue, list, or remediation APIs or appear on customer surfaces.

8.3. The initial pilot does not require a Coding Plans audit-log history for admin inventory upload or manual revocation actions. Inventory lifecycle state, Upstream Plan ID, request/completion timestamps, attempt count, and sanitized failure information **MUST** record current disposition without retaining raw credentials after remediation starts.

8.4. Current quota responses and logs **MUST NOT** contain Managed Plan Credentials, Provider Management Credentials, authorization headers, raw provider bodies or messages, inventory metadata, Upstream Plan IDs, Upstream Usage IDs, usernames, fingerprints, ciphertext, or provider-native quota fields. Provider responses **MUST** be bounded, validated, and normalized to an explicit non-secret subscription quota-window contract before leaving the Cloud boundary. The initial quota-window contract **MUST NOT** represent monetary balances or purchased-credit balances as subscription quota.

### 2026-09-25 -- MiniMax Token Plan closed to new signups

- Closed MiniMax Token Plan Plus, Max, and Ultra to new signups and new Availability Notification Intents, superseding 1.5's prior unconditional catalog requirement.
- Confirmed a live MiniMax subscription created before closure continues under its existing terms while Kilo completes removal of MiniMax from the Plan Catalog.
- Administrative inventory, upload, and remediation surfaces retain MiniMax visibility per 4.2 and 8.2 for as long as any MiniMax inventory or subscription remains.

### 2026-08-11 -- BytePlus Enterprise Coding Plan catalog copy

- Renamed BytePlus catalog offerings to Enterprise Coding Plan Lite and Enterprise Coding Plan Pro.
- Required both BytePlus offerings to display Zero Data Retention catalog copy.

### 2026-08-06 -- BytePlus Coding Plan usage integration

- Added Provider Management Credential and Upstream Usage ID definitions for provider control-plane quota lookups.
- Allowed scoped control-plane authorization for BytePlus while preserving owner, live-subscription, assignment, and server-only data-boundary requirements.
- Clarified that the BytePlus upload identifier is the assigned provider username used to resolve a seat.

### 2026-10-14 -- Ordinary Kilo Auto routing for Coding Plan users

- Updated §6.4 so Kilo Auto no longer prefers the Coding Plan default model.
- Coding Plan users are routed through ordinary Kilo Auto routing.

### 2026-12-08 -- BytePlus Coding Plan supported models

- Updated 1.6 to the models BytePlus currently supports: removed `bytedance-seed-code`, `kimi-k2.5`, `glm-5.1`, and `gpt-oss-120b`, which BytePlus deprecated, and added `glm-5.3-flash` and `deepseek-v4.1-flash`.
- Updated 4.10 so BytePlus credentials are validated with `dola-seed-2.0-lite`.
