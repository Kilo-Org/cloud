/**
 * PR-specific operation-ledger wire markers shared by the web PR routers and
 * the mobile ledger classifiers. The mobile ledger maps these by exact string
 * match onto localized copy and uses them to decide retryability and
 * operation-key rotation, so they must come from this one module.
 */

/**
 * The ambiguous PR outcome copy for a given PR term (`PR`, `pull request`,
 * `merge request`). Built from one template so every provider surface shares
 * the same sentence shape.
 */
export function prOperationAmbiguousMessage(subject: string): string {
  return `Couldn't confirm — check the ${subject} before retrying.`;
}

/** The GitHub PR surface's ambiguous outcome marker. */
export const PR_OPERATION_AMBIGUOUS_MESSAGE = prOperationAmbiguousMessage('PR');

/** The GitHub conflict sentence used when GitHub returns 405/409 without text. */
export const PR_OPERATION_CONFLICT_MESSAGE = 'GitHub reported a conflict for this PR';
