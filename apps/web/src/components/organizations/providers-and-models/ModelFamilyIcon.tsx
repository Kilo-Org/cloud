import type { ComponentType } from 'react';
import { Box } from 'lucide-react';
import { ClaudeLogo } from '@/components/auth/ClaudeLogo';
import { GoogleLogo } from '@/components/auth/GoogleLogo';
import { OpenAILogo } from '@/components/auth/OpenAILogo';
import { MiniMaxPlanIcon } from '@/components/subscriptions/coding-plans/MiniMaxPlanIcon';
import { getModelFamily, type ModelFamily } from './modelFamily';

/** A logo component, or the name of a file in `public/logos/models`. */
const LOGOS: Record<ModelFamily, ComponentType | string> = {
  claude: ClaudeLogo,
  openai: OpenAILogo,
  gemini: 'gemini',
  google: GoogleLogo,
  qwen: 'qwen',
  mistral: 'mistral',
  deepseek: 'deepseek',
  glm: 'zai',
  meta: 'meta',
  grok: 'grok',
  nvidia: 'nvidia',
  kimi: 'kimi',
  minimax: MiniMaxPlanIcon,
  amazon: 'aws',
  bytedance: 'bytedance',
  cohere: 'cohere',
  ling: 'ling',
  liquid: 'liquid',
  longcat: 'longcat',
  perplexity: 'perplexity',
  stepfun: 'stepfun',
  tencent: 'hunyuan',
  upstage: 'upstage',
};

function FamilyLogo({ family }: { family: ModelFamily }) {
  const Logo = LOGOS[family];
  if (typeof Logo !== 'string') return <Logo />;
  return <img src={`/logos/models/${Logo}.svg`} alt="" className="size-5 object-contain" />;
}

export function ModelFamilyIcon({ modelId }: { modelId: string }) {
  const family = getModelFamily(modelId);
  return (
    <span
      aria-hidden="true"
      data-model-family={family}
      className="flex size-5 shrink-0 items-center justify-center"
    >
      {family ? (
        <FamilyLogo family={family} />
      ) : (
        <Box className="text-muted-foreground size-4 opacity-50" />
      )}
    </span>
  );
}
