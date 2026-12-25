import {
  networkSecretInputSchema,
  NETWORK_SECRET_LIMITS,
  type NetworkSecretChange,
  type NetworkSecretInput,
  type NetworkSecretPolicy,
} from '@kilocode/worker-utils/network-secrets';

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
    if (issue.code === 'too_big') return 'Variable name must be 128 characters or fewer.';
    if (issue.code === 'invalid_format') {
      return 'Use letters, numbers, and underscores, starting with a letter or underscore.';
    }
    return issue.code === 'custom' ? issue.message : 'Enter a valid variable name.';
  }
  if (field === 'value') {
    if (issue.code === 'too_small') return 'Value is required.';
    if (issue.code === 'too_big') return 'Value must be 8192 characters or fewer.';
    return issue.code === 'custom' ? issue.message : 'Enter a valid value.';
  }
  if (field === 'allowedHosts') {
    if (issue.code === 'too_small') return 'Enter at least one allowed domain.';
    if (issue.code === 'too_big') {
      return issue.path.length === 1
        ? `Enter at most ${NETWORK_SECRET_LIMITS.MAX_HOSTS} allowed domains.`
        : 'Allowed domains must be 253 characters or fewer.';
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
