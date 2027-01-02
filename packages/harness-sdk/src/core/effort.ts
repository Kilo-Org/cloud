/**
 * How hard the model should think. The model SDKs and the gateway spell the
 * levels this way; `none` asks a reasoning model not to think at all.
 *
 * This is not `maxTokens`. `maxTokens` is a wall the server enforces and the
 * model cannot see; effort is a dial the model itself follows. A reasoning
 * model spends its thinking out of `maxTokens`, so a low wall and a high effort
 * together produce no answer at all.
 *
 * This module is the single source for the effort levels. It stays free of
 * imports so other packages can share the tuple without pulling in the rest of
 * the harness SDK.
 */
const EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
type Effort = (typeof EFFORTS)[number];

export { EFFORTS, type Effort };
