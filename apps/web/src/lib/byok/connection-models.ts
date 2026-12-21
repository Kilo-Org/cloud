import { resolveClaudeBillingModel } from '@kilocode/web-shared/lib/ai-gateway/claude-billing/routing';
import { getOpenAiChatGptCandidateModel } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/routing';
import { lookupOpenAiModelSupport } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/served-models';
import type { ByokModel } from './types';

async function connectionWarning(connection: 'chatgpt' | 'claude', id: string) {
  if (connection === 'claude') {
    const model = await resolveClaudeBillingModel(id);
    if (!model) return 'Not supported by Claude linked billing';
    if (model.endsWith('-fast')) return 'Fast mode support is unverified';
    return;
  }

  const model = await getOpenAiChatGptCandidateModel('responses', id);
  const served = model ? await lookupOpenAiModelSupport(model) : false;
  if (served === false) return 'Not supported by ChatGPT';
  if (served === null) return 'Could not verify ChatGPT support';
  return undefined;
}

/** Show the catalog before linking, including variants the connection cannot serve. */
export function connectionModels(
  connection: 'chatgpt' | 'claude',
  catalog: readonly { id: string; name: string }[]
): Promise<ByokModel[]> {
  const prefix = connection === 'chatgpt' ? 'openai/' : 'anthropic/';
  return Promise.all(
    catalog
      .filter(({ id }) => id.startsWith(prefix) || id.startsWith(`~${prefix}`))
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(async ({ id, name }): Promise<ByokModel> => ({
        id,
        name,
        costTracking: 'unavailable',
        warning: await connectionWarning(connection, id),
      }))
  );
}
