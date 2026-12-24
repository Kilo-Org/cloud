export type ModelFamily =
  | 'claude'
  | 'openai'
  | 'gemini'
  | 'google'
  | 'qwen'
  | 'mistral'
  | 'deepseek'
  | 'glm'
  | 'meta'
  | 'grok'
  | 'nvidia'
  | 'kimi'
  | 'minimax'
  | 'amazon'
  | 'bytedance'
  | 'cohere'
  | 'ling'
  | 'liquid'
  | 'longcat'
  | 'perplexity'
  | 'stepfun'
  | 'tencent'
  | 'upstage';

const FAMILY_BY_AUTHOR: ReadonlyMap<string, ModelFamily> = new Map([
  ['anthropic', 'claude'],
  ['openai', 'openai'],
  ['google', 'google'],
  ['qwen', 'qwen'],
  ['mistralai', 'mistral'],
  ['deepseek', 'deepseek'],
  ['z-ai', 'glm'],
  ['meta', 'meta'],
  ['meta-llama', 'meta'],
  ['x-ai', 'grok'],
  ['nvidia', 'nvidia'],
  ['moonshotai', 'kimi'],
  ['minimax', 'minimax'],
  ['amazon', 'amazon'],
  ['bytedance-seed', 'bytedance'],
  ['cohere', 'cohere'],
  ['inclusionai', 'ling'],
  ['liquid', 'liquid'],
  ['meituan', 'longcat'],
  ['perplexity', 'perplexity'],
  ['stepfun', 'stepfun'],
  ['tencent', 'tencent'],
  ['upstage', 'upstage'],
]);

const FAMILY_BY_NAME: ReadonlyMap<string, ModelFamily> = new Map([
  ['claude', 'claude'],
  ['gpt', 'openai'],
  ['gemini', 'gemini'],
  ['gemma', 'google'],
  ['qwen', 'qwen'],
  ['mistral', 'mistral'],
  ['mixtral', 'mistral'],
  ['deepseek', 'deepseek'],
  ['glm', 'glm'],
  ['llama', 'meta'],
  ['grok', 'grok'],
  ['nemotron', 'nvidia'],
  ['kimi', 'kimi'],
  ['minimax', 'minimax'],
]);

const FAMILY_NAME = new RegExp(`(?:^|[-_.])(${[...FAMILY_BY_NAME.keys()].join('|')})(?![a-z])`);

/**
 * The well-known family of a model, or `undefined`. The author decides, except
 * for Gemini, which has its own mark. Other authors' models, such as fine-tunes,
 * get the first family that their name mentions.
 */
export function getModelFamily(modelId: string): ModelFamily | undefined {
  const [author, name = ''] = modelId.toLowerCase().replace(/^~/, '').split('/', 2);
  const family = FAMILY_BY_AUTHOR.get(author);
  if (family === 'google' && name.startsWith('gemini')) return 'gemini';
  return family ?? FAMILY_BY_NAME.get(FAMILY_NAME.exec(name)?.[1] ?? '');
}
