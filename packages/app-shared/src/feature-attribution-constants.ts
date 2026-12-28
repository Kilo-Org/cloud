/**
 * Dependency-free feature attribution contract.
 *
 * Keep this module free of zod or other runtime dependencies so isolated
 * bundles and parity tests can import the canonical header and allow-list
 * without pulling in the full `@kilocode/app-shared` graph.
 *
 * To add a new feature: add it to FEATURE_VALUES, then have the caller send
 * the FEATURE_HEADER with that value.
 */

export const FEATURE_VALUES = [
  'vscode-extension',
  'jetbrains-extension',
  'jetbrains-plugin',
  'autocomplete',
  'parallel-agent',
  'managed-indexing',
  'cli',
  'desktop',
  'daemon',
  'cloud-agent',
  'cloud-agent-web',
  'code-review',
  'code-review-memory',
  'agent-manager',
  'security-agent',
  'security-remediation',
  'slack',
  'discord',
  'github',
  'linear',
  'bot',
  'webhook',
  'scheduled',
  'kiloclaw',
  'openclaw',
  'direct-gateway',
  'quick-chat',
  'mobile-chat',
  'embeddings',
  'kiloclaw-embedding',
  'openclaw-embedding',
  'gastown',
  'mobile-voice-input',
  'tool-summary-translation',
] as const;

export type FeatureValue = (typeof FEATURE_VALUES)[number];

export const FEATURE_HEADER = 'x-kilocode-feature';
