import 'server-only';
import { ClaudeBillingConnectionStatus } from '@kilocode/db/schema-types';
import { markByokAvailable } from '@kilocode/web-shared/lib/ai-gateway/byok/available-model';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { isClaudeModel } from '@kilocode/web-shared/lib/ai-gateway/providers/anthropic/claude-model';
import { isLatestAliasId } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-model-metadata';
import { getCachedClaudeBillingByokAvailability } from '@kilocode/web-shared/lib/ai-gateway/catalog-billing-cache';
import { isClaudeOperatorConfigured } from './operator';
import { resolveClaudeBillingModel } from './routing';
import { getGrantedClaudeBillingConnection, type ClaudeBillingOwner } from './store';

const ANTHROPIC_MODEL_PREFIX = /^anthropic\//i;

/**
 * Returns `models` with the Claude models a linked Claude organization pays for
 * marked BYOK-available, so clients show the BYOK badge as they do for Sign in
 * with ChatGPT. A marked model comes back with `hasUserByokAvailable: true` and
 * `isFree: false`; one it does not mark is returned unchanged. The list is
 * unchanged when the owner has no connected link. The caller runs it after
 * `addUserByokAvailability`.
 */
export async function tagClaudeBillingByokModels<
  T extends { id: string; hasUserByokAvailable?: boolean; isFree?: boolean },
>(owner: ClaudeBillingOwner, models: T[]): Promise<T[]> {
  if (!isClaudeOperatorConfigured()) return models;
  // A lagging replica only delays the badge, which later page loads recompute. Only
  // the connected boolean is cached; the connection row and its profile are not.
  const connected = await getCachedClaudeBillingByokAvailability(owner, async () => {
    const granted = await getGrantedClaudeBillingConnection(owner, readDb);
    return granted?.connection.status === ClaudeBillingConnectionStatus.Connected;
  });
  if (!connected) return models;

  const candidates: number[] = [];
  for (let i = 0; i < models.length; i++) {
    const model = models[i];
    if (model.hasUserByokAvailable === true) continue;
    const id = model.id.trim();
    if (isLatestAliasId(id) || (ANTHROPIC_MODEL_PREFIX.test(id) && isClaudeModel(id))) {
      candidates.push(i);
    }
  }

  const served =
    candidates.length > 0
      ? await Promise.all(candidates.map(index => resolveClaudeBillingModel(models[index].id)))
      : [];

  let result: T[] | null = null;
  const annotate = (index: number) => {
    result ??= models.slice();
    result[index] = markByokAvailable(models[index]);
  };

  for (let i = 0; i < candidates.length; i++) {
    if (served[i] !== null) annotate(candidates[i]);
  }
  for (let i = 0; i < models.length; i++) {
    const model = models[i];
    if (model.hasUserByokAvailable === true && model.isFree !== false) annotate(i);
  }
  return result ?? models;
}
