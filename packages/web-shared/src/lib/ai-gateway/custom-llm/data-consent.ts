import { custom_llm_data_consents } from '@kilocode/db/schema';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import type { DrizzleConnection } from '@kilocode/web-shared/lib/drizzle';
import { and, eq } from 'drizzle-orm';

/** The web app page where a user accepts the data terms of a custom LLM. */
export function customLlmDataConsentPath(modelId: string): string {
  return `/consent/${modelId.split('/').map(encodeURIComponent).join('/')}`;
}

export function customLlmDataConsentUrl(modelId: string): string {
  return `${APP_URL}${customLlmDataConsentPath(modelId)}`;
}

/** When the user accepted the data terms of the custom LLM with this public id, or null. */
export async function getCustomLlmDataConsentDate(
  fromDb: DrizzleConnection,
  userNumericId: number,
  modelId: string
): Promise<string | null> {
  const [row] = await fromDb
    .select({ created_at: custom_llm_data_consents.created_at })
    .from(custom_llm_data_consents)
    .where(
      and(
        eq(custom_llm_data_consents.user_numeric_id, userNumericId),
        eq(custom_llm_data_consents.model_id, modelId)
      )
    )
    .limit(1);
  return row?.created_at ?? null;
}
