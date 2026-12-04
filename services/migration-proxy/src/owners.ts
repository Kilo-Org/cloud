/**
 * The code owners of `packages/db/src/migrations/` (contract §5 step 5, R5-M1), pinned by their
 * immutable GitHub user ids, read with `gh api users/<login> -q .id`. A review counts only when its
 * `user.id` is listed here. Changing an owner is one reviewed PR that edits this file and
 * `.github/CODEOWNERS` together; this file sits under `/services/migration-proxy/`, which the same
 * owners own.
 */
export const MIGRATION_CODE_OWNERS: readonly { id: number; login: string }[] = [
  { id: 54751, login: 'eshurakov' },
  { id: 4062236, login: 'iscekic' },
  { id: 12196001, login: 'chrarnoldus' },
  { id: 6687139, login: 'intentionally-left-nil' },
  { id: 166173, login: 'kirillk' },
];

/** The CODEOWNERS pattern whose owner set must be exactly the team. */
export const MIGRATIONS_CODEOWNERS_PATTERN = '/packages/db/src/migrations/';

/** The GitHub team `.github/CODEOWNERS` must name for the migrations folder. */
export const MIGRATIONS_CODEOWNERS_TEAM = '@Kilo-Org/cloud-codeowners';

export type OwnersCheck = 'ok' | 'owners_mismatch' | 'owners_unreadable';

/**
 * Requires `.github/CODEOWNERS` to name exactly `@Kilo-Org/cloud-codeowners` (case-insensitive)
 * for the migrations folder. A missing or unreadable file is `owners_unreadable`; a missing line,
 * an extra owner, an individual handle, another team, or an email is `owners_mismatch`. GitHub
 * uses the last matching line, so only that line is compared. Review verification separately
 * requires every approver to be a pinned id in `MIGRATION_CODE_OWNERS` (`isPinnedOwner`).
 */
export function checkCodeowners(text: string | null): OwnersCheck {
  if (text === null) return 'owners_unreadable';
  const lines = text
    .split('\n')
    .map(line => line.replace(/#.*$/, '').trim().split(/\s+/))
    .filter(tokens => tokens[0] === MIGRATIONS_CODEOWNERS_PATTERN);
  const owners = lines.at(-1)?.slice(1);
  if (owners === undefined || owners.length !== 1) return 'owners_mismatch';
  const [owner] = owners;
  return owner?.toLowerCase() === MIGRATIONS_CODEOWNERS_TEAM.toLowerCase()
    ? 'ok'
    : 'owners_mismatch';
}

export function isPinnedOwner(userId: number): boolean {
  return MIGRATION_CODE_OWNERS.some(owner => owner.id === userId);
}
