// HTTP upgrade headers are ignored by older Workers. Adding a hello field would
// break their strict frame schema and disable negotiated secret redaction.
export const WORKTREE_RUNTIME_HEADER = 'x-kilo-worktree-runtime';
export const WORKTREE_RUNTIME_VERSION = '1';

export const WORKSPACE_CONFIGURATION_HEADER = 'x-kilo-workspace-configuration';
export const WORKSPACE_CONFIGURATION_VERSION = '1';
export const FRESH_ALLOCATION_HEADER = 'x-kilo-fresh-allocation';
export const FRESH_ALLOCATION_VERSION = '1';

export const RUNTIME_INSTRUCTIONS_HEADER = 'x-kilo-runtime-instructions';
export const RUNTIME_INSTRUCTIONS_VERSION = '1';
export const RUNTIME_WEB_SEARCH_HEADER = 'x-kilo-runtime-web-search';
export const RUNTIME_WEB_SEARCH_VERSION = '2';

// Advertised on the upgrade by wrappers that understand
// `reviewPublicationTarget`. Older Workers ignore the unknown header, and older
// wrappers reject the field, so the union of both support levels is the Sandbox
// DO's projection decision.
export const REVIEW_PUBLICATION_HEADER = 'x-kilo-review-publication';
export const REVIEW_PUBLICATION_VERSION = '1';

// Advertised on the upgrade by wrappers that understand `expectedHeadSha`.
// Older Workers ignore the unknown header, and older wrappers reject the field,
// so the union of both support levels is the Sandbox DO's projection decision.
export const REVIEW_EXPECTED_HEAD_HEADER = 'x-kilo-review-expected-head';
export const REVIEW_EXPECTED_HEAD_VERSION = '1';

// Advertised on the upgrade by wrappers that understand the delivery-only
// `initialPrompt` proof on prompt payloads. Older Workers ignore the unknown
// header, and older wrappers reject the field, so the Sandbox DO projects it
// only when the wrapper advertises support.
export const INITIAL_PROMPT_PROOF_HEADER = 'x-kilo-initial-prompt-proof';
export const INITIAL_PROMPT_PROOF_VERSION = '1';

export const KILO_CLI_VERSION_HEADER = 'x-kilo-cli-version';
export const WRAPPER_VERSION_HEADER = 'x-kilo-wrapper-version';

// The Kilo runtime the wrapper actually runs. The Worker records it per run so
// v1 (`kilo`) and v2 (`kilo2`) outcomes can be compared.
export const RUNTIME_HARNESS_HEADER = 'x-kilo-runtime-harness';
export const RUNTIME_HARNESSES = ['kilo', 'kilo2'] as const;
export type RuntimeHarness = (typeof RUNTIME_HARNESSES)[number];

export function parseRuntimeHarness(value: string | null | undefined): RuntimeHarness | undefined {
  return RUNTIME_HARNESSES.find(harness => harness === value);
}
