/**
 * The lab that made a model, and whether its weights are published, for the
 * public provider race. Lab names match the `model_provider_company` values of
 * the kilocode-dbt `model_dim` seed this replaces, since kilo.ai styles labs by
 * those names. Open weights is decided per model, not per lab: a lab's rule is
 * preceded by rules for its exceptions.
 */
export type ModelLab = {
  provider: string;
  isOpenWeights: boolean;
};

type LabRule = ModelLab & { pattern: RegExp };

// Start of the id or of a path, dotted-vendor or colon segment, so patterns
// such as `step` do not match inside unrelated words like `footstep`.
const B = String.raw`(?:^|[/.:])`;

function rule(provider: string, isOpenWeights: boolean, pattern: string): LabRule {
  return { provider, isOpenWeights, pattern: new RegExp(pattern) };
}

// Matched against the normalized id in order; the first match wins.
const NAME_RULES: LabRule[] = [
  rule('Xiaomi', true, String.raw`mimo|${B}mi-lite|${B}(hunter|healer)-alpha`),
  rule(
    'Stealth',
    false,
    String.raw`giga-?potato|${B}sonic(-|$)|${B}sonoma-|${B}horizon-(alpha|beta)|${B}[a-z][a-z-]*-alpha(-|$)|${B}space-bunny|${B}glyph-cluster|bert-nebulon`
  ),

  rule('OpenAI', true, String.raw`gpt-oss|whisper`),
  rule(
    'OpenAI',
    false,
    String.raw`${B}(gpt-?\d|o[1345](-|$)|chatgpt|codex|text-embedding|dall-e|davinci)`
  ),
  rule('Anthropic', false, String.raw`claude`),
  rule('Google', true, String.raw`gemma`),
  rule('Google', false, String.raw`gemini|${B}(palm-?2|learnlm)`),
  rule('xAI', false, String.raw`grok`),
  rule('Z.ai', false, String.raw`glm-[\d.]+v?-(turbo|flashx|prime)`),
  rule('Z.ai', true, String.raw`glm`),
  rule(
    'Alibaba',
    false,
    String.raw`${B}(qwen[\w.-]*|qa-[\d.]+)-(max|plus|turbo)|qwen-vl-(max|plus)|qwen3\.[5-7]-flash|qwen3-coder-flash|qwen[\w.]*-omni-flash`
  ),
  rule('Alibaba', true, String.raw`qwen|qwq`),
  rule('MoonshotAI', true, String.raw`kimi|moonshot|${B}k3(-|$)`),
  rule('MiniMax', true, String.raw`minimax|${B}abab`),
  rule(
    'Mistral',
    false,
    String.raw`mistral-(embed|ocr|saba|medium-(3|3\.1|3-1|2\d*)(-\d{4}|$))|(magistral|devstral)-medium|codestral-(embed|25)`
  ),
  rule(
    'Mistral',
    true,
    String.raw`mistral|mixtral|devstral|codestral|magistral|pixtral|voxtral|ministral|${B}spectre`
  ),
  rule('DeepSeek', true, String.raw`deepseek`),
  rule('StepFun', true, String.raw`stepfun|harbor-rl|${B}step-?(\d|flash|max|air)`),
  rule('Poolside', true, String.raw`laguna`),
  rule('NVIDIA', true, String.raw`nemotron`),
  rule('Tencent', true, String.raw`hunyuan|${B}hy-?(\d|mt)`),
  rule('InclusionAI', true, String.raw`${B}(ling|ring)-\d|inclusionai`),
  rule('ByteDance', true, String.raw`seed-oss|ui-tars`),
  rule('ByteDance', false, String.raw`dola-seed|doubao|ark-code|bytedance|${B}seed-[\d]`),
  rule('Kwaipilot', false, String.raw`kat-coder|kwaipilot`),
  rule('Baidu', true, String.raw`ernie-(4\.5|5\.5-flash)`),
  rule('Baidu', false, String.raw`ernie|cobuddy|qianfan`),
  rule('Meta', true, String.raw`muse-(spark-open|glimmer)`),
  rule('Meta', false, String.raw`${B}muse-`),
  rule('Meta', true, String.raw`llama`),
  rule('Microsoft', true, String.raw`${B}phi-\d|wizardlm|mai-ds`),
  rule('Amazon', false, String.raw`${B}nova-(\d|lite|pro|micro|premier)|${B}titan-`),
  rule('Cohere', true, String.raw`${B}command-(a|r)`),
  rule('Cohere', false, String.raw`north-mini`),
  rule('Perplexity', true, String.raw`r1-1776`),
  rule('Perplexity', false, String.raw`${B}sonar|pplx`),
  rule('Inception', false, String.raw`mercury`),
  rule('Arcee', true, String.raw`${B}trinity-`),
  rule('Meituan', true, String.raw`longcat`),
  rule('Liquid', true, String.raw`${B}lfm-?\d`),
  rule('NexAGI', false, String.raw`${B}nex-n\d`),
  rule('CoreThink', false, String.raw`corethink`),
  rule('GitHub', false, String.raw`copilot`),
  rule('Astron', false, String.raw`astron-code`),
  rule('Morph', true, String.raw`${B}morph-`),
  rule('Relace', false, String.raw`relace`),
  rule('AI21', true, String.raw`jamba`),
  rule('01.AI', false, String.raw`yi-large`),
  rule('01.AI', true, String.raw`${B}yi-`),
  rule('AllenAI', true, String.raw`olmo`),
  rule('NousResearch', true, String.raw`hermes`),
  rule('IBM', true, String.raw`granite`),
  rule('Agerica', true, String.raw`deepcoder`),
  rule('Reflection', true, String.raw`${B}beam-`),
  rule('Xiaohongshu', true, String.raw`${B}dots[.-]?\d|dots-studio|rednote`),
  rule('Thinking Machines', true, String.raw`${B}inkling`),

  // Kilo-internal deployments of a lab's model match that lab above; the rest
  // are unreleased models under codenames.
  rule('Stealth', false, String.raw`kilo-internal/|supernova|kopernik|hephaestus|${B}volta-`),
];

// Labs of model ids whose name no rule above recognizes, keyed by a path or
// dotted-vendor segment such as `nvidia` in `nvidia/new-model` or `openai` in
// `global.openai.new-model`. Labs whose release policy is unknown are listed as
// closed until a model is verified open.
const VENDOR_LABS: Record<string, ModelLab> = {
  inflection: { provider: 'Inflection', isOpenWeights: false },
  rekaai: { provider: 'Reka', isOpenWeights: false },
  writer: { provider: 'Writer', isOpenWeights: false },
  'aion-labs': { provider: 'Aion Labs', isOpenWeights: false },
  apodex: { provider: 'Apodex', isOpenWeights: false },
  baai: { provider: 'BAAI', isOpenWeights: true },
  deepcogito: { provider: 'DeepCogito', isOpenWeights: true },
  'dots-studio': { provider: 'Xiaohongshu', isOpenWeights: true },
  essentialai: { provider: 'Essential AI', isOpenWeights: true },
  particle: { provider: 'Particle', isOpenWeights: false },
  'particle-ai': { provider: 'Particle', isOpenWeights: false },
  'prime-intellect': { provider: 'Prime Intellect', isOpenWeights: true },
  radixark: { provider: 'RadixArk', isOpenWeights: true },
  recursive: { provider: 'Recursive', isOpenWeights: true },
  reflection: { provider: 'Reflection', isOpenWeights: true },
  'rednote-hilab': { provider: 'Xiaohongshu', isOpenWeights: true },
  sakana: { provider: 'Sakana AI', isOpenWeights: false },
  'sentence-transformers': { provider: 'sentence-transformers', isOpenWeights: true },
  thinkingmachines: { provider: 'Thinking Machines', isOpenWeights: true },
  typesafe: { provider: 'Typesafe', isOpenWeights: false },
  upstage: { provider: 'Upstage', isOpenWeights: false },
  'xingchen-agi': { provider: 'Xingchen AGI', isOpenWeights: false },
  '01-ai': { provider: '01.AI', isOpenWeights: true },
  ai21: { provider: 'AI21', isOpenWeights: true },
  alibaba: { provider: 'Alibaba', isOpenWeights: true },
  allenai: { provider: 'AllenAI', isOpenWeights: true },
  amazon: { provider: 'Amazon', isOpenWeights: false },
  anthropic: { provider: 'Anthropic', isOpenWeights: false },
  'arcee-ai': { provider: 'Arcee', isOpenWeights: true },
  baidu: { provider: 'Baidu', isOpenWeights: false },
  'bytedance-seed': { provider: 'ByteDance', isOpenWeights: false },
  bytedance: { provider: 'ByteDance', isOpenWeights: false },
  cohere: { provider: 'Cohere', isOpenWeights: false },
  deepseek: { provider: 'DeepSeek', isOpenWeights: true },
  google: { provider: 'Google', isOpenWeights: false },
  inception: { provider: 'Inception', isOpenWeights: false },
  inclusionai: { provider: 'InclusionAI', isOpenWeights: true },
  kwaipilot: { provider: 'Kwaipilot', isOpenWeights: false },
  liquid: { provider: 'Liquid', isOpenWeights: true },
  meituan: { provider: 'Meituan', isOpenWeights: true },
  'meta-llama': { provider: 'Meta', isOpenWeights: true },
  meta: { provider: 'Meta', isOpenWeights: false },
  microsoft: { provider: 'Microsoft', isOpenWeights: true },
  minimax: { provider: 'MiniMax', isOpenWeights: true },
  mistral: { provider: 'Mistral', isOpenWeights: true },
  mistralai: { provider: 'Mistral', isOpenWeights: true },
  moonshotai: { provider: 'MoonshotAI', isOpenWeights: true },
  'nex-agi': { provider: 'NexAGI', isOpenWeights: false },
  nousresearch: { provider: 'NousResearch', isOpenWeights: true },
  nvidia: { provider: 'NVIDIA', isOpenWeights: true },
  openai: { provider: 'OpenAI', isOpenWeights: false },
  perplexity: { provider: 'Perplexity', isOpenWeights: false },
  poolside: { provider: 'Poolside', isOpenWeights: false },
  qwen: { provider: 'Alibaba', isOpenWeights: true },
  stealth: { provider: 'Stealth', isOpenWeights: false },
  stepfun: { provider: 'StepFun', isOpenWeights: true },
  'stepfun-ai': { provider: 'StepFun', isOpenWeights: true },
  tencent: { provider: 'Tencent', isOpenWeights: true },
  'x-ai': { provider: 'xAI', isOpenWeights: false },
  xai: { provider: 'xAI', isOpenWeights: false },
  xiaomi: { provider: 'Xiaomi', isOpenWeights: true },
  'z-ai': { provider: 'Z.ai', isOpenWeights: true },
  zai: { provider: 'Z.ai', isOpenWeights: true },
};

const OTHER: ModelLab = { provider: 'other', isOpenWeights: false };

// Customers pointing Kilo at their own checkpoints or endpoints: URI and path
// ids (s3://, gs://, ...), `ckpt:` checkpoint refs and HuggingFace class names
// such as AtlasForCausalLM. Single-org noise no lab can be attributed for.
const INFRASTRUCTURE_MODEL = /:\/\/|^ckpt:|forcausallm$/i;

// Lowercased with `_` and spaces as `-`, without the `~` alias prefix or a
// `:free`-style tag, so `(-|$)` boundaries also hold before a tag.
function normalizeModelId(model: string): string {
  return model
    .trim()
    .toLowerCase()
    .replace(/^~+/, '')
    .replace(/[_\s]+/g, '-')
    .replace(/(:[\w.-]+)+$/, '');
}

function labOf(model: string | null): ModelLab | null {
  if (!model) return null;
  const normalized = normalizeModelId(model);
  const nameRule = NAME_RULES.find(({ pattern }) => pattern.test(normalized));
  if (nameRule) return { provider: nameRule.provider, isOpenWeights: nameRule.isOpenWeights };
  const segments = normalized
    .split('/')
    .slice(0, -1)
    .flatMap(segment => segment.split('.'));
  for (const segment of segments) {
    const vendorLab = VENDOR_LABS[segment];
    if (vendorLab) return vendorLab;
  }
  return null;
}

export function isInfrastructureModel(model: string): boolean {
  return INFRASTRUCTURE_MODEL.test(model.trim());
}

/**
 * The lab of the model that served a request, falling back to the requested
 * model when the served model is missing or unrecognized, so router ids such
 * as `openrouter/free` are attributed to the model behind them. Unrecognized
 * models are `other`.
 */
export function resolveModelLab(model: string | null, requestedModel: string | null): ModelLab {
  return labOf(model) ?? labOf(requestedModel) ?? OTHER;
}
