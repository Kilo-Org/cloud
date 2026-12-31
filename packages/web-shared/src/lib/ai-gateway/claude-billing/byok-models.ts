import 'server-only';
import { ClaudeBillingConnectionStatus } from '@kilocode/db/schema-types';
import { markByokAvailable } from '@kilocode/web-shared/lib/ai-gateway/byok/available-model';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { isClaudeModel } from '@kilocode/web-shared/lib/ai-gateway/providers/anthropic/claude-model';
import { isLatestAliasId } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-model-metadata';
import {
  claudeBillingByokEligibilityOwnerKey,
  getOrLoadClaudeBillingByokEligibility,
} from './byok-eligibility-cache';
import { isClaudeOperatorConfigured } from './operator';
import { resolveClaudeBillingModel } from './routing';
import {
  getGrantedClaudeBillingConnection,
  type ClaudeBillingOwner,
  type GrantedClaudeBillingConnectionLoader,
} from './store';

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

function isUnmarkedClaudeCandidate(model: ByokTagModel): boolean {
  if (model.hasUserByokAvailable === true) return false;
  const id = model.id.trim();
  return isLatestAliasId(id) || (ANTHROPIC_MODEL_PREFIX.test(id) && isClaudeModel(id));
}

function needsFreeNormalization(model: ByokTagModel): boolean {
  return model.hasUserByokAvailable === true && model.isFree !== false;
}

function mayTagAnyModel(models: ByokTagModel[]): boolean {
  for (const model of models) {
    if (isUnmarkedClaudeCandidate(model) || needsFreeNormalization(model)) return true;
  }
  return false;
}

async function tagConnectedClaudeBillingModels<T extends ByokTagModel>(models: T[]): Promise<T[]> {
  const candidates: number[] = [];
  for (let i = 0; i < models.length; i++) {
    if (isUnmarkedClaudeCandidate(models[i])) candidates.push(i);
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
    if (needsFreeNormalization(models[i])) annotate(i);
  }
  return result ?? models;
}

export async function prepareClaudeBillingByokEligibility(
  owner: ClaudeBillingOwner,
  loadGrantedConnection?: GrantedClaudeBillingConnectionLoader
): Promise<ClaudeBillingByokEligibility> {
  if (!isClaudeOperatorConfigured()) return { kind: 'inactive' };
  const ownerKey = claudeBillingByokEligibilityOwnerKey(owner);
  const active = await getOrLoadClaudeBillingByokEligibility(ownerKey, async () => {
    // A lagging replica only delays the badge, which later page loads recompute.
    const granted = loadGrantedConnection
      ? await loadGrantedConnection(owner)
      : await getGrantedClaudeBillingConnection(owner, readDb);
    return granted?.connection.status === ClaudeBillingConnectionStatus.Connected;
  });
  return active
    ? { kind: 'active', tagModels: tagConnectedClaudeBillingModels }
    : { kind: 'inactive' };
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
>(
  owner: ClaudeBillingOwner,
  models: T[],
  loadGrantedConnection?: GrantedClaudeBillingConnectionLoader
): Promise<T[]> {
  if (!mayTagAnyModel(models)) return models;
  const eligibility = loadGrantedConnection
    ? await prepareClaudeBillingByokEligibility(owner, loadGrantedConnection)
    : await prepareClaudeBillingByokEligibility(owner);
  return eligibility.kind === 'active' ? eligibility.tagModels(models) : models;
}
