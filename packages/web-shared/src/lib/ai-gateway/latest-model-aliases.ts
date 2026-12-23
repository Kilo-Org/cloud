export const LATEST_ALIAS_PREFIX = '~';

export function isLatestAliasId(modelId: string): boolean {
  return modelId.startsWith(LATEST_ALIAS_PREFIX);
}

export const CLAUDE_SONNET_LATEST_MODEL_ALIAS = '~anthropic/claude-sonnet-latest';
