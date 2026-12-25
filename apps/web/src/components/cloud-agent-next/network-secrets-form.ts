import {
  networkSecretInputSchema,
  NETWORK_SECRET_LIMITS,
  type NetworkSecretChange,
  type NetworkSecretInput,
  type NetworkSecretPolicy,
} from '@kilocode/worker-utils/network-secrets';

const { MAX_KEY_LENGTH: KEY_LIMIT, MAX_VALUE_LENGTH } = NETWORK_SECRET_LIMITS;

export type NetworkSecretDraft = NetworkSecretPolicy & { key: string; value?: string };

export type NetworkSecretFormState = {
  key: string;
  secret: string;
  domains: string;
  replacing: boolean;
};
export const emptyNetworkSecretForm: NetworkSecretFormState = {
  key: '',
  secret: '',
  domains: '',
  replacing: false,
};
export function hasPendingNetworkSecret(form: NetworkSecretFormState): boolean {
  return Boolean(form.key || form.secret || form.domains || form.replacing);
}

type NetworkSecretValidationResult =
  | { ok: true; data: NetworkSecretInput }
  | { ok: false; message: string };

type NetworkSecretIssue = {
  path: PropertyKey[];
  code: string;
  message: string;
};

const networkSecretFieldOrder: ReadonlyMap<PropertyKey, number> = new Map([
  ['key', 0],
  ['value', 1],
  ['allowedHosts', 2],
]);

function networkSecretIssueMessage(issue: NetworkSecretIssue): string {
  const field = issue.path[0];
  if (field === 'key') {
    if (issue.code === 'too_small') return 'Variable name is required.';
    if (issue.code === 'too_big') return `Variable name must be ${KEY_LIMIT} characters or fewer.`;
    if (issue.code === 'invalid_format') {
      return 'Use letters, numbers, and underscores, starting with a letter or underscore.';
    }
    return issue.code === 'custom' ? issue.message : 'Enter a valid variable name.';
  }
  if (field === 'value') {
    if (issue.code === 'too_small') return 'Value is required.';
    if (issue.code === 'too_big') return `Value must be ${MAX_VALUE_LENGTH} characters or fewer.`;
    return issue.code === 'custom' ? issue.message : 'Enter a valid value.';
  }
  if (field === 'allowedHosts') {
    if (issue.code === 'too_small') return 'Enter at least one allowed domain.';
    if (issue.code === 'too_big') {
      return issue.path.length === 1
        ? `Enter at most ${NETWORK_SECRET_LIMITS.MAX_HOSTS} allowed domains.`
        : `Allowed domains must be ${NETWORK_SECRET_LIMITS.MAX_HOST_LENGTH} characters or fewer.`;
    }
    if (issue.code === 'invalid_format') {
      return 'Enter a valid domain name, such as example.com.';
    }
    return issue.code === 'custom' ? issue.message : 'Enter a valid allowed domain.';
  }
  return 'Check the network secret.';
}

/**
 * Validates the form in field order and replaces generic schema-library text with clear guidance.
 */
export function validateNetworkSecretForm(
  form: NetworkSecretFormState
): NetworkSecretValidationResult {
  const parsed = networkSecretInputSchema.safeParse({
    key: form.key,
    value: form.secret,
    allowedHosts: form.domains.split(/[\s,]+/).filter(Boolean),
    locations: ['header'],
  });
  if (parsed.success) return { ok: true, data: parsed.data };

  let firstIssue: NetworkSecretIssue | undefined;
  let firstRank = Infinity;
  for (const issue of parsed.error.issues) {
    const rank = networkSecretFieldOrder.get(issue.path[0]) ?? networkSecretFieldOrder.size;
    if (rank < firstRank) {
      firstIssue = issue;
      firstRank = rank;
    }
  }
  return {
    ok: false,
    message: firstIssue ? networkSecretIssueMessage(firstIssue) : 'Check the network secret.',
  };
}

export function buildNetworkSecretChanges(
  saved: readonly NetworkSecretDraft[],
  current: readonly NetworkSecretDraft[]
): NetworkSecretChange[] {
  return [
    ...saved
      .filter(row => !current.some(candidate => candidate.key === row.key))
      .map(row => ({ key: row.key, delete: true as const })),
    ...current.flatMap(row =>
      row.value === undefined ? [] : [networkSecretInputSchema.parse(row)]
    ),
  ];
}

export type NetworkSecretSaveFailure = { key: string; message: string };

const NETWORK_SECRET_SAVE_CONCURRENCY = 4;

/**
 * Applies every change, finishing deletes before upserts so replacing a key cannot hit the
 * profile variable limit. Independent saves within each phase run with bounded concurrency, and
 * failures are returned in input order so earlier changes are not hidden.
 */
export async function saveNetworkSecretChanges(
  changes: readonly NetworkSecretChange[],
  apply: (change: NetworkSecretChange) => Promise<unknown>,
  concurrency: number = NETWORK_SECRET_SAVE_CONCURRENCY
): Promise<NetworkSecretSaveFailure[]> {
  const limit = Math.max(1, Math.floor(concurrency) || 1);
  const failures = new Array<NetworkSecretSaveFailure | undefined>(changes.length);
  const deletes: number[] = [];
  const upserts: number[] = [];
  changes.forEach((change, index) => {
    if ('delete' in change) {
      deletes.push(index);
    } else {
      upserts.push(index);
    }
  });

  const runPhase = async (indexes: readonly number[]) => {
    let next = 0;
    const worker = async () => {
      while (next < indexes.length) {
        const index = indexes[next];
        next += 1;
        if (index === undefined) continue;
        const change = changes[index];
        if (!change) continue;
        try {
          await apply(change);
        } catch (error) {
          failures[index] = {
            key: change.key,
            message: error instanceof Error ? error.message : 'Could not save this network secret.',
          };
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(limit, indexes.length) }, () => worker()));
  };

  await runPhase(deletes);
  await runPhase(upserts);
  return failures.filter((failure): failure is NetworkSecretSaveFailure => failure !== undefined);
}

/** Keeps only the values of failed changes, so a retry sends only what did not land. */
export function draftAfterFailedSave(
  draft: readonly NetworkSecretDraft[],
  failures: readonly NetworkSecretSaveFailure[]
): NetworkSecretDraft[] {
  const failed = new Set(failures.map(failure => failure.key));
  return draft.map(({ value, ...row }) =>
    value !== undefined && failed.has(row.key) ? { ...row, value } : row
  );
}

export function networkSecretSaveFailureMessage(
  failures: readonly NetworkSecretSaveFailure[],
  changeCount: number
): string {
  const keys = [...new Set(failures.map(failure => failure.key))].join(', ');
  const reason = (failures[0]?.message ?? '').replace(/[.!?]?$/, '.');
  const saved = changeCount > failures.length ? ' Your other changes were saved.' : '';
  return `Could not save ${keys}: ${reason}${saved}`;
}
