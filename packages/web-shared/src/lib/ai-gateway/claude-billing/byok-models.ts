import 'server-only';
import { ClaudeBillingConnectionStatus } from '@kilocode/db/schema-types';
import { markByokAvailable } from '@kilocode/web-shared/lib/ai-gateway/byok/available-model';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { isClaudeModel } from '@kilocode/web-shared/lib/ai-gateway/providers/anthropic/claude-model';
import { isLatestAliasId } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-model-metadata';
import { isClaudeOperatorConfigured } from './operator';
import { resolveClaudeBillingModel } from './routing';
import { getGrantedClaudeBillingConnection, type ClaudeBillingOwner } from './store';

const ANTHROPIC_MODEL_PREFIX = /^anthropic\//i;

type ByokTagModel = { id: string; hasUserByokAvailable?: boolean; isFree?: boolean };

/**
 * The request-scoped Claude billing BYOK eligibility of one owner. Preparation
 * reads the link once so a caller can start it while other catalog work runs,
 * then tag the settled model list without reading the link again.
 */
export type ClaudeBillingByokEligibility =
  | { kind: 'inactive' }
  | {
      kind: 'active';
      tagModels<T extends ByokTagModel>(models: T[]): Promise<T[]>;
    };

async function tagConnectedClaudeBillingModels<T extends ByokTagModel>(models: T[]): Promise<T[]> {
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

export async function prepareClaudeBillingByokEligibility(
  owner: ClaudeBillingOwner
): Promise<ClaudeBillingByokEligibility> {
  if (!isClaudeOperatorConfigured()) return { kind: 'inactive' };
  // A lagging replica only delays the badge, which later page loads recompute.
  const granted = await getGrantedClaudeBillingConnection(owner, readDb);
  if (granted?.connection.status !== ClaudeBillingConnectionStatus.Connected) {
    return { kind: 'inactive' };
  }
  return { kind: 'active', tagModels: tagConnectedClaudeBillingModels };
}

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
  const eligibility = await prepareClaudeBillingByokEligibility(owner);
  return eligibility.kind === 'active' ? eligibility.tagModels(models) : models;
}
