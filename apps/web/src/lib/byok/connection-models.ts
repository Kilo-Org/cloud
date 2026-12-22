import { resolveClaudeBillingModel } from '@kilocode/web-shared/lib/ai-gateway/claude-billing/routing';
import { getOpenAiChatGptCandidateModel } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/routing';
import { lookupOpenAiModelSupport } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/served-models';
import type { ByokModel } from './types';

/** Show catalog capabilities before linking, independent of the user's plan or grant. */
export async function connectionModels(
  connection: 'chatgpt' | 'claude',
  catalog: readonly { id: string; name: string }[]
): Promise<ByokModel[]> {
  const prefix = connection === 'chatgpt' ? 'openai/' : 'anthropic/';
  const rows = await Promise.all(
    catalog
      .filter(({ id }) => id.startsWith(prefix) || id.startsWith(`~${prefix}`))
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(async ({ id, name }): Promise<ByokModel | null> => {
        const row = { id, name, costTracking: false };
        if (connection === 'claude') {
          return (await resolveClaudeBillingModel(id)) ? row : null;
        }
        const model = await getOpenAiChatGptCandidateModel('responses', id);
        const available = model ? await lookupOpenAiModelSupport(model).catch(() => null) : false;
        return { ...row, available };
      })
  );
  return rows.filter(row => row !== null);
}
