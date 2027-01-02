import { i18n } from '@/i18n';
import { formatDate } from '@/lib/format';
import { type InstancePickerInstance } from '@/lib/picker-bridge';
import { sessionBranchLabel } from '@/lib/session-branch-label';
import { parseTimestamp } from '@/lib/utils';

export type LabeledInstance = InstancePickerInstance & {
  /** Native row identifier, independent of displayed facts and input order. */
  testID: string;
  /** Exact branch/start text rendered without further truncation by the picker. */
  displayFacts: string;
  /** Stable connection hash, only when the displayed identity still has a peer. */
  dedupSuffix: string | null;
};

export type InstancePickerListItem =
  | { key: string; type: 'header'; kind: InstancePickerInstance['kind'] }
  | { key: string; type: 'instance'; instance: LabeledInstance };

export function instancePickerListItems(instances: InstancePickerInstance[], locale: string) {
  const labeled = dedupeInstanceLabels(instances, locale);
  const items: InstancePickerListItem[] = [];
  for (const kind of ['remote', 'cli'] as const) {
    const group = labeled.filter(instance => instance.kind === kind);
    if (group.length > 0) {
      items.push({ key: `header:${kind}`, type: 'header', kind });
      for (const instance of group) {
        items.push({ key: instance.connectionId, type: 'instance', instance });
      }
    }
  }
  return items;
}

/** Preserve every connection and its order; disambiguate displayed identities, not raw metadata. */
export function dedupeInstanceLabels(
  instances: InstancePickerInstance[],
  locale = i18n.language
): LabeledInstance[] {
  const labels = new Map<string, LabeledInstance>();
  return instances.map(instance => {
    // The picker prints the branch a session row paints, so the stored
    // percent-encoded form (`fix/%E8%AB%8B%E6%B1%82...`) never reaches the
    // label; the shortening then counts the characters the user reads.
    // eslint-disable-next-line typescript-eslint/no-misused-spread -- Preserve the existing code-point shortening boundary without splitting surrogate pairs.
    const branch = [...(sessionBranchLabel(instance.gitBranch) ?? '')];
    const displayBranch = branch.length > 20 ? `${branch.slice(0, 20).join('')}…` : branch.join('');
    const startedAt = instance.startedAt === null ? null : parseTimestamp(instance.startedAt);
    const started =
      startedAt !== null && Number.isFinite(startedAt.getTime())
        ? `${i18n.t('codeReviewer.reviewDetail.started', { lng: locale })} ${formatDate(
            startedAt,
            locale,
            { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }
          )}`
        : '';
    const displayFacts = [displayBranch, started].filter(Boolean).join(' · ');
    // Kind already has its own group. Compare only the facts the user can see,
    // including shortened branches and start times displayed to the minute.
    const labelKey = JSON.stringify([
      instance.kind,
      instance.name,
      instance.projectName,
      displayFacts,
    ]);
    const row: LabeledInstance = {
      ...instance,
      testID: `instance-picker-row-${shortConnectionIdHash(instance.connectionId)}`,
      displayFacts,
      dedupSuffix: null,
    };
    const peer = labels.get(labelKey);
    if (peer) {
      peer.dedupSuffix = shortConnectionIdHash(peer.connectionId);
      row.dedupSuffix = shortConnectionIdHash(row.connectionId);
    } else {
      labels.set(labelKey, row);
    }
    return row;
  });
}

/**
 * Produce a 6-char hex suffix that:
 *   - is stable for a given `connectionId` (so the same row keeps the same
 *     suffix across polls)
 *   - is short enough to read at a glance
 *   - is derived purely from the connectionId (no UI-side state needed)
 *
 * `globalThis.crypto.subtle` is unavailable on Hermes, so we use a small
 * multiplicative string hash instead (the same pattern as the existing
 * deterministic-hue hash in `@/lib/agent-color.ts#agentColor` — no bitwise
 * operators, repo lint forbids them). The suffix is purely a visual
 * disambiguator, not a cryptographic identifier; this gives more than
 * enough collision resistance for the at-most-a-handful of CLI instances a
 * single user runs.
 */
function shortConnectionIdHash(connectionId: string): string {
  let hash = 0;
  for (let i = 0; i < connectionId.length; i += 1) {
    const codePoint = connectionId.codePointAt(i) ?? 0;
    hash = Math.trunc(hash * 31 + codePoint) % 2_147_483_647;
  }
  return Math.abs(hash).toString(16).padStart(6, '0').slice(0, 6);
}

/**
 * Pure classification of the instance picker's four feature states, per the
 * accepted plan's matrix. Kept separate from `InstancePickerScreen`'s JSX so
 * each state's trigger condition — and its distinctness from its
 * neighbors — is unit-testable without mounting the screen:
 *   - `loading`: the query has never produced data (not the same as a
 *     successful empty response).
 *   - `error`: the query itself failed (retryable — Retry CTA). Distinct
 *     from `empty`, which is a *successful* zero-instance response.
 *   - `ready`: a successful response, `instances` may be an empty array
 *     (the caller renders the Refresh-CTA empty card in that case) or
 *     populated (rows + Check for the selected one).
 */
type InstancePickerViewState =
  | { kind: 'loading' }
  | { kind: 'error' }
  | { kind: 'ready'; instances: InstancePickerInstance[] };

export function resolveInstancePickerViewState(input: {
  isLoading: boolean;
  isError: boolean;
  instances: InstancePickerInstance[];
}): InstancePickerViewState {
  if (input.isLoading) {
    return { kind: 'loading' };
  }
  if (input.isError) {
    return { kind: 'error' };
  }
  return { kind: 'ready', instances: input.instances };
}
