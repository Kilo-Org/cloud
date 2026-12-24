/** Display names by provider key: the provider's id in lowercase letters and digits. */
export const INFERENCE_PROVIDER_NAMES: Readonly<Record<string, string>> = {
  ai21: 'AI21 Labs',
  aionlabs: 'Aion Labs',
  akashml: 'AkashML',
  antdigital: 'Ant Digital',
  arceeai: 'Arcee AI',
  assemblyai: 'AssemblyAI',
  atlascloud: 'Atlas Cloud',
  bedrock: 'Amazon Bedrock',
  blackbox: 'BLACKBOX AI',
  blackforestlabs: 'Black Forest Labs',
  boundless: 'Boundless',
  bytedance: 'ByteDance',
  byteplus: 'BytePlus',
  claudeplatformonaws: 'Claude Platform on AWS',
  corethink: 'CoreThink',
  coreweave: 'CoreWeave',
  dekallm: 'Deka LLM',
  deepinfra: 'DeepInfra',
  deepseek: 'DeepSeek',
  digitalocean: 'DigitalOcean',
  edenai: 'Eden AI',
  fireworks: 'Fireworks AI',
  friendli: 'FriendliAI',
  genlabs: 'GenLabs',
  gigapotato: 'Giga Potato',
  gmicloud: 'GMI Cloud',
  google: 'Google',
  inception: 'Inception',
  inceptron: 'Inceptron',
  inferencenet: 'Inference.net',
  ionet: 'io.net',
  ionstream: 'ionstream',
  mara: 'MARA',
  meituan: 'Meituan LongCat',
  minimax: 'MiniMax',
  modelrun: 'ModelRun',
  moonshotai: 'Moonshot AI',
  ncompass: 'NCompass',
  nearai: 'NEAR AI',
  nexagi: 'Nex AGI',
  nextbit: 'NextBit',
  novita: 'Novita AI',
  nvidia: 'NVIDIA',
  openai: 'OpenAI',
  openaichatgpt: 'OpenAI (ChatGPT)',
  opencodego: 'OpenCode Go',
  openinference: 'OpenInference',
  openrouter: 'OpenRouter',
  orcarouter: 'OrcaRouter',
  other: 'Other',
  pareto: 'Pareto',
  particle: 'Particle AI',
  primeintellect: 'Prime Intellect',
  runinfra: 'RunInfra',
  runware: 'Runware',
  sambanova: 'SambaNova',
  sailresearch: 'Sail Research',
  sakana: 'Sakana AI',
  scaledown: 'ScaleDown',
  siliconflow: 'SiliconFlow',
  stealth: 'Stealth',
  stepfun: 'StepFun',
  streamlake: 'StreamLake',
  thinkingmachines: 'Thinking Machines',
  together: 'Together AI',
  typesafe: 'TypeSafe',
  wandb: 'Weights & Biases',
  xai: 'SpaceXSI',
  zai: 'Z.ai',
};

/** The name of a provider without an entry in `INFERENCE_PROVIDER_NAMES`. */
export function titleCaseProvider(provider: string): string {
  return provider
    .replace(/[-_]+/g, ' ')
    .trim()
    .toLowerCase()
    .replace(/(^|\s)\w/g, character => character.toUpperCase());
}

/** The display name of a canonical provider id, as the usage API's `inferenceProvider` returns it. */
export function inferenceProviderName(id: string): string {
  const name = Object.hasOwn(INFERENCE_PROVIDER_NAMES, id)
    ? INFERENCE_PROVIDER_NAMES[id]
    : undefined;
  return name ?? titleCaseProvider(id);
}
