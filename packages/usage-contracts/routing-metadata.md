# Routing usage metadata contract

T2 of the [Auto Model Visibility proposal](https://pages-dev.kiloapps.io/p/f8988b36-7f37-4c03-9910-dea5d05cc11d/Auto-Model-Visibility-Backend-Proposal), Phase 1 Efficient/Frontier direct path, reconciled with the decision-time T1 response.

## Phase 1 scope and T1 mapping

Phase 1 accepts the internal direct gateway decision record for Auto Efficient and Auto Frontier. T2 supplies reusable nullable storage. T3 maps the decision at answer time and associates it with actual inference usage. Phase 2 adds custom-pool capture in T27 and reporting against the pool-default baseline in T28.

T1 keeps labels and classifier attributes in their existing fields and adds provenance, switch and fresh-ranking context under `decision.routing`. The gateway helper `toRoutingUsageMetadata` in `packages/web-shared/src/lib/ai-gateway/auto-model/routing-usage-metadata.ts` selects reportable fields from the parsed `AutoRoutingDecisionResponse`:

| T1 response field | Usage metadata | Mapping |
|---|---|---|
| `decision.taskType`, `decision.subtaskType` | `task_type`, `subtask_type` | Explicit code maps below; classifier labels are retained when there is no decision |
| `classifierResult.classification.contextComplexity`, `reasoningComplexity`, `riskLevel`, `executionMode` | `context_complexity`, `reasoning_complexity`, `risk_level`, `execution_mode` | Explicit code maps below; unknown for sticky/no-classification decisions |
| `classifierResult.classification.requiresTools` | `requires_tools` | Boolean or null; independent of tools offered |
| `decision.routing.labelSource` | `classification_source` | `fresh` → 1, `cached` → 2 (`cache`), `sticky` → 3; old responses leave it unknown |
| `decision.routing.switched` | `model_switched` | Preserve true, false or null independently; never derive it from label source or switch reason |
| `decision.switchReason` | `switch_reason` | `threshold` → 1, `cost` → 2, `capability` → 3; null/omitted stays unknown |
| `decision.routing.mode.effective` | `fresh_pick_mode` | Mode used by the fresh ranking, distinct from classifier execution mode |
| `decision.routing.mode.configured`, `.source`, `.override` | `routing_mode_setting`, `routing_mode_source`, `routing_mode_override` | Underlying setting and its origin, plus the engine's explicit override; never infer from the final model |
| `decision.routing.freshPick.model`, `.variant` | `fresh_pick_model`, `fresh_pick_variant` | Fresh ranking winner; may differ from retained `decision.model` |
| `decision.routing.candidates` | `routing_candidates` | Bounded projected candidate list in engine order; see units and bounds below |
| `decision.routing.candidateCount` | `routing_candidate_count` | Total selection candidates before the reporting cap |
| `decision.tableVersion` | `routing_table_version` | Opaque text or null |
| `decision.model`, `decision.variant` | `picked_model`, `picked_variant` | Original router pick before gateway fallback; legacy `reasoningEffort` is retained as its legacy variant key if no canonical variant exists |
| Known built-in or custom pool route dispatched by the gateway | `routing_outcome` | T3 records the auto or fallback dispatch (custom pools: [Phase 2](#phase-2-custom-pools)); unknown/out-of-scope stays null; the helper does not return this field |
| Client parent session | `parent_session_id` | T3 collects it separately on eligible calls; the helper does not return this field |

The helper only accepts reporting for `kilo-auto/efficient` and `kilo-auto/frontier`; custom pool IDs and decisions with custom entries yield unknowns from it, and custom pools use the Phase 2 projection instead. It creates a new object containing only reportable scalars and an explicitly projected candidate list, never copies `classifierResult.normalized`, confidence, prompt text, provider hints or nested input, and never infers a new routing provenance from the old `decision.sticky` flag. No live writer calls the helper in T2. T3 owns live collection and the known built-in route dispatched by the gateway; this label does not assert upstream success.

The existing core `model`, `requested_model`, cost and `auto_model` tier remain the inference/selection identity. There is no new pool-default or Kilo-wide baseline column here: Phase 1 savings computes the Kilo-wide comparison in later reporting tasks. A standalone `sticky` boolean is intentionally absent; the sticky label source describes how labels were obtained, independently of model switching.

## Storage and wire values

All fields below remain additive metadata keys in `UsageRecordRequestSchema`. Storage uses nullable columns on `microdollar_usage_metadata`, with five string keys resolved to integer dictionary IDs by the Frankfurt writer. Missing keys from legacy senders parse as null. No backfill, metadata-column default, metadata index or usage-view change is required. Three dictionaries each have a serial primary key and a unique text-key index.

Closed lists use explicit positive PostgreSQL smallint codes on both the wire and in storage. The exported constants and validators in `@kilocode/usage-contracts` are the writer/reader contract. Never derive codes from array order, renumber them, or reuse retired codes. Reserve null for unknown/not applicable, including historical rows; 0 is not a code. Readers turn unrecognized or malformed values in every optional reporting field into null independently, preserving the billing record and valid sibling fields. The inferred writer types still permit only known codes or null. Deploy readers for an appended code before writers emit it to preserve that new label rather than recording unknown.

| Metadata field | SQL type | Stable codes or value |
|---|---|---|
| `fresh_pick_mode` | `smallint` | 1 = `cost_per_accuracy`, 2 = `best_accuracy`, 3 = `cheapest`; effective fresh-ranking mode |
| `routing_mode_setting` | `smallint` | Same mode codes; setting before engine override |
| `routing_mode_source` | `smallint` | 1 = `org`, 2 = `user`, 3 = `default`; for a built-in tier the setting source, with org taking precedence over user then default; for a custom pool the pool owner's scope |
| `routing_mode_override` | `smallint` | 1 = `low_confidence`, 2 = `no_candidate_meets_threshold`; null when no override |
| `fresh_pick_model` | `integer` via `fresh_pick_model_id` | Fresh ranking winner model; 1–512 well-formed Unicode characters without NUL, otherwise null |
| `fresh_pick_variant` | `integer` via `fresh_pick_variant_id` | Fresh ranking winner variant; 1–128 well-formed Unicode characters without NUL, or null |
| `routing_candidates` | `jsonb` | Up to 10 projected candidate objects in engine order; malformed or oversized lists become null |
| `routing_candidate_count` | `integer` | Full pre-cap count, 0–2147483647; null when missing or invalid |
| `task_type` | `smallint` | 1 = `implementation`, 2 = `debugging`, 3 = `refactoring`, 4 = `planning_design`, 5 = `investigation`, 6 = `agentic_execution` |
| `subtask_type` | `smallint` | 1 = `feature_development`, 2 = `code_generation`, 3 = `test_creation`, 4 = `bug_fixing`, 5 = `test_repair`, 6 = `root_cause_analysis`, 7 = `code_cleanup`, 8 = `architecture_improvement`, 9 = `migration`, 10 = `architecture_design`, 11 = `technical_planning`, 12 = `system_design`, 13 = `repo_exploration`, 14 = `codebase_understanding`, 15 = `external_research`, 16 = `tool_usage`, 17 = `terminal_operations`, 18 = `multi_step_execution` |
| `context_complexity` | `smallint` | 1 = `small`, 2 = `medium`, 3 = `large` |
| `reasoning_complexity` | `smallint` | 1 = `low`, 2 = `medium`, 3 = `high` |
| `risk_level` | `smallint` | 1 = `low`, 2 = `medium`, 3 = `high` |
| `execution_mode` | `smallint` | 1 = `answer_only`, 2 = `code_change`, 3 = `command_execution`, 4 = `multi_step_project` |
| `routing_outcome` | `smallint` | 1 = `auto`, 2 = `fallback`, 3 = `unavailable` |
| `classification_source` | `smallint` | 1 = `fresh`, 2 = `cache`, 3 = `sticky` |
| `switch_reason` | `smallint` | 1 = `threshold`, 2 = `cost`, 3 = `capability` |
| `model_switched` | `boolean` | true = changed model/variant, false = retained, null = no known decision-time incumbent |
| `requires_tools` | `boolean` | true/false; null means unknown |
| `picked_model` | `integer` via `picked_model_id` | Opaque text identifier; null when absent |
| `picked_variant` | `integer` via `picked_variant_id` | Opaque text identifier; null when absent |
| `routing_table_version` | `integer` via `routing_table_version_id` | Opaque text identifier; null when absent |
| `parent_session_id` | `text` | Opaque text identifier; null when absent |

The wire and T1 keep opaque strings: no database IDs travel through the gateway, queue or replay payload. `picked_model_id` and `fresh_pick_model_id` resolve through the shared `routing_model` dictionary; `picked_variant_id` and `fresh_pick_variant_id` through `routing_variant`; `routing_table_version_id` through its own dictionary. Parent session IDs and named candidate JSON objects remain unchanged.

The writer independently validates each lookup key (model/version: 1–512 UTF-16 code units; variant: 1–128; well-formed Unicode, no NUL). Invalid or oversized keys become null without rejecting billing or truncating identity. Case and whitespace are preserved. Gateway-built metadata validates these identifiers before the legacy top-level NUL-stripping helper runs, so malformed identities become null rather than altered strings. Model-only and variant-only selections retain either valid member. Bounds apply at storage; the wire shape and values remain unchanged.

Each shared dictionary receives one deduplicated multi-value upsert, sorted with C collation. Explicit dependencies enforce model, variant, then version ordering. Existing keys avoid writes; concurrent unseen keys resolve through the existing repository ON CONFLICT pattern in the same billing statement and transaction. Repeated picked/fresh keys share one ID. Lookups introduce no extra network round trip but do add database work; performance evidence must be reported separately from correctness. Reads resolve IDs with left joins; the usage view is unchanged. These dictionaries deliberately do not reuse the requested-tier `auto_model`, legacy `reasoning_setting`, or the rollup's truncated `usage_model` domain.

## Meaning and expected blanks

- `task_type` and `subtask_type` are the labels available when the answer was routed. Preserve either available label independently. Missing task type displays as Unclassified; do not invent a code for it. Sticky decisions may retain labels with all classifier attributes null. A missing route can retain labels with no pick.
- `context_complexity`, `reasoning_complexity`, `risk_level`, `execution_mode` and `requires_tools` describe the classifier output. Missing attributes stay unknown. `requires_tools` is the classifier guess; existing `has_tools` records tools offered.
- `classification_source`: fresh means a classification obtained for this request, including speculative work used for the answer; cache means a reused saved classification; sticky means an immediate answer on the incumbent, potentially with a background recheck. Background results must not rewrite the answer's snapshot. This is distinct from the router's existing `source: benchmark`.
- `routing_outcome`: auto means the gateway dispatched the known built-in Auto route or a custom pool's ranked entry; fallback means it dispatched the known built-in fallback route or a custom pool's fallback entry. An upstream failure, including a 429 with zero tokens, does not change that dispatch label. Unknown or out-of-scope dispatches, manual calls and legacy messages leave it null. The reusable contract retains the stable `unavailable` code; do not infer it from upstream failure. Classifier billing rows leave answer-routing fields null; identifying classifier rows and copying their product context are separate work.
- `model_switched` preserves T1’s switch observation independently of label source. It is null when no decision-time incumbent exists; false means the engine retained its incumbent. This is the engine’s comparison at decision time, not an assertion about prior or current observed inference. Never infer false from a missing switch reason or a sticky label source.
- `switch_reason` is null for a first pick or retained incumbent. Threshold covers denied, off-route or below-bar incumbents; capability covers input/context limits; cost covers a mode's switch condition.
- `picked_model` and `picked_variant` preserve the router pick before gateway fallback. The existing core `model` remains the served model; `requested_model` is the dispatched request model. A no-pick route leaves the pick and variant null. A model-only pick may have a null variant.
- `routing_table_version` identifies the benchmark table used for that decision; null when unavailable. `parent_session_id` is the opaque client parent session ID, including on manual usage when supplied; root sessions and unsupported clients leave it null. No UUID restriction or new join is introduced.
- `fresh_pick_mode` records the mode the fresh ranking used; `routing_mode_setting` is the resolved underlying setting. `routing_mode_source` describes the setting's origin for a built-in tier and the owner scope for a custom pool, while `routing_mode_override` records the engine reason for changing that setting. Copy each observation independently. `execution_mode` remains the classifier attribute. An absent or invalid mode subfield leaves only that usage field null.
- `fresh_pick_model`/`fresh_pick_variant` preserve the fresh winner even when the engine retained its incumbent in `picked_model`/`picked_variant`. Missing fresh selection leaves both null. Within a partial selection, preserve either valid model or variant independently; an invalid or missing member leaves only its own field null. Sticky label source does not erase an available ranking snapshot.
- Each `routing_candidates` object contains only `model`, `variant`, `accuracy`, `avgCostUsd`, and `estimatedRequestCostUsd`. Model and variant bounds match the fresh-pick identifiers. Accuracy is a finite benchmark score from 0 to 1. `avgCostUsd` is finite nonnegative mean benchmark USD per benchmark case. `estimatedRequestCostUsd` is a finite nonnegative USD estimate per request, as the engine ranked it. It may be the table's published estimate, a value repriced with benchmark cost plus the request's uncached prompt input, or (for an unpriced candidate during repricing) the published estimate falling back to benchmark average. That last fallback retains the benchmark cost basis; it is not observed inference cost. Null means no estimate existed. Preserve 0 independently of null. No token counts, normalized input, confidence, provider settings or prompts are stored.
- Candidate data comes from the decision-time selection snapshot, after filtering, mapping and any repricing. No rescoring or new reads occur. At most 10 candidates are reported, and `routing_candidate_count` retains the full count. Decision projection keeps valid entries in engine order. Missing, non-array, oversized, and nonempty lists with no valid entries become null. Explicit empty lists stay empty. Raw usage ingress maps a list with any invalid entry to null and keeps the rest of the usage record.

## Schema and reader-first rollout

1. Publish/apply the additive database migration and make the updated shared contract available to receivers. Review the generated migration against the target branch; regenerate its SQL, snapshot and journal after overlapping schema branches land. Do not reuse a stale journal position.
2. Deploy the Frankfurt usage writer with these insert columns and the updated usage ingest contract before enabling any gateway writers. Ingest validates at publication and consumption: an older deployment strips unknown keys, so a writer-first rollout silently loses routing metadata. Drain old consumer versions and preserve the updated receiver on rollback while messages with new fields remain queued.
3. Verify a legacy fixture and a fully populated fixture through serialization, queue acceptance, consumer forwarding and persistence. Confirm codes and nulls survive, and billed cost and idempotency remain unchanged.
4. Only then release new routing/gateway writers. The contract change alone initializes existing callers to null and provides the pure projection helper; the [gateway writer](#gateway-writer) wires routing labels and the parent header into live writes. Do not backfill old usage.

No production schema application, deployment or live-data verification is part of T2.

## Gateway writer

The gateway (`packages/web-shared/src/lib/ai-gateway`) is the live writer:

- `fetchEfficientAutoDecision` calls `toRoutingUsageMetadata` on the full parsed decide response, while `classifierResult` is still available, and returns only the mapped fields with the decision.
- The fields are saved on the answer's usage for Auto Efficient, Auto Frontier and the balanced alias, including Organization Auto routes that resolve to them. `routing_outcome` is the route the gateway dispatched: `auto` for the router's pick, `fallback` for Auto Efficient's static fallback (no decision, an unusable pick such as one outside the organization's region, or an uncatalogued variant) and for a router fallback decision. Auto Frontier has no static fallback: without a usable pick it answers unavailable and writes no answer row. The decision fields are kept on a fallback, so `picked_model` can differ from the served `model`. Requests that never reach inference write no row, so the gateway does not write `unavailable`. When an upstream error after dispatch, such as a 429 or partial output, reaches usage accounting, the row keeps `routing_outcome` and `has_error` records the failure. A platform-funded 402 answers before accounting and writes no answer row. Benchmark cases cannot request Auto models, so their no-charge receipts carry no routing fields.
- `parent_session_id` comes from the Kilo client's `X-KiloCode-Parent-TaskId` header on every gateway usage row, manual or Auto. A value longer than the 500-character header bound is unknown rather than truncated.
- Classifier rows never carry answer-routing fields. The gateway sends the validated product feature and the parent session to the worker as optional decide-payload keys, and the worker copies them onto its classifier rows. A malformed key reads as unknown instead of rejecting the decision.
- Before the direct and queued writes, each routing field is checked on its own against `RoutingUsageMetadataSchema`, and text must be well-formed Unicode without NUL bytes so the record's sanitizer cannot turn it into a different identifier. Opaque identifiers are also bounded, in UTF-16 code units: `picked_model` and `routing_table_version` at 512, `picked_variant` at 128, and `parent_session_id` at the gateway's 500-unit header bound. An invalid value is recorded as null and named in the `usage metadata value outside the usage contract; recorded as null` log, without the value. Billing and the other fields are unchanged.

## Phase 2 custom pools

- A direct gateway request and a signed CLI gateway pick carry the same decision-time fields, except that the CLI record omits the candidate list. Their usage row joins the fields to the observed model, provider and billing by usage ID. `auto_model` keeps its existing meaning, the requested auto model: when Organization Auto delegates to a pool it stays `kilo-auto/org`, and the pool is identified only by `custom_router_id`. A custom pool's configured mode comes from its owner scope (`user` or `org`). The built-in tier's mode precedence applies only to built-in picks.
- `microdollar_usage_metadata.custom_router_id` is the nullable UUID of the saved pool selected at dispatch. Direct gateway routing copies it from the pool snapshot. New CLI gateway decisions sign the UUID and must match the saved pool at redemption. A deleted pool's UUID remains on its old usage, even when another pool uses the same slug. It is set on gateway answer rows only: older tokens and usage records, classifier charges (gateway and worker), and other answers leave the UUID unknown. Match reports on the billed organization and exact pool UUID. Deploy the migration and updated usage receiver before the gateway writer.
- For a custom pool, `routing_outcome` is `auto` for the selected ranked entry and `fallback` for the pool's default or first servable entry when ranking produced no usable pick. `picked_model` keeps the worker's selected target, including an alias when the gateway resolves it to a concrete model. A fallback retains the pool's configured mode and owner scope. A successful fresh or cached classification still supplies the labels and attributes. Missing ranking fields remain unknown.
- The CLI receives the existing dispatch response and forwards the signed token unchanged. The optional encrypted reporting record carries the projected fields, with no normalized input, prompt text, confidence, provider hints or parent session ID. The gateway opens it only after the signed dispatch is authorized, and treats a missing or unreadable record as unknown. The record never includes `routing_candidates`; `routing_candidate_count` is kept. Its plaintext is capped at 2 KiB, so the header stays well under Node's 16 KiB limit; a larger record is omitted and the decision still dispatches. The direct gateway path stores the full record, candidates included, with no size budget. Multiple inference requests can redeem the same unexpired decision and inherit the same classification, so repeated CLI redemptions weigh label distributions differently from direct requests; deduplicating them is separate work. Each usage row counts its own observed inference.
- A CLI-only selection is a worker event, `auto_routing_client_selection`. Reporting coverage stays unknown without a durable count of those events. Only gateway-observed usage contributes to answer spend or request outcomes.
