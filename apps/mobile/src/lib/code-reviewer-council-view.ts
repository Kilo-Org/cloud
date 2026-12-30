/**
 * The council editor's read gate. On a council-capable platform, the review
 * config and repository lists can start with the entitlement read instead of
 * waiting for it to settle, because both are required by the editor the
 * entitlement is checking for. Personal scopes, builds without the rollout
 * flag, Bitbucket, and settled refusals never start those speculative reads.
 */
export function councilQueriesEnabled(input: {
  pending: boolean;
  allowed: boolean;
  platformSupportsCouncil: boolean;
  personal: boolean;
}): boolean {
  if (input.personal || !input.platformSupportsCouncil) {
    return false;
  }
  if (input.pending) {
    return true;
  }
  return input.allowed;
}

const COUNCIL_REPOSITORY_ROW_MIN_HEIGHT = 48;
const COUNCIL_REPOSITORY_ROW_VERTICAL_PADDING = 21;
const COUNCIL_REPOSITORY_ROW_LINE_HEIGHT = 17.5;
const COUNCIL_REPOSITORY_ROW_SEPARATOR_HEIGHT = 0.5;
const COUNCIL_REPOSITORY_ROW_DEFAULT_HEIGHT =
  COUNCIL_REPOSITORY_ROW_MIN_HEIGHT + COUNCIL_REPOSITORY_ROW_SEPARATOR_HEIGHT;

/** How many repository option rows the bounded nested viewport shows. */
export const COUNCIL_REPOSITORY_VISIBLE_ROWS = 6;

/**
 * One repository cell's full height at the current Dynamic Type scale,
 * including the grouped hairline a non-last cell draws below its row. A cell is
 * a `ChoiceRow` (`min-h-[48px]`, `py-3` around one accepted `text-sm` line box)
 * inside a `RowGroupItem`.
 */
export function councilRepositoryRowHeight(fontScale: number): number {
  const scale = Number.isFinite(fontScale) && fontScale > 0 ? fontScale : 1;
  return (
    Math.max(
      COUNCIL_REPOSITORY_ROW_MIN_HEIGHT,
      COUNCIL_REPOSITORY_ROW_VERTICAL_PADDING + COUNCIL_REPOSITORY_ROW_LINE_HEIGHT * scale
    ) + COUNCIL_REPOSITORY_ROW_SEPARATOR_HEIGHT
  );
}

type CouncilRepositoryListPlan =
  | { virtualized: false; viewportRows: number; height: null }
  | { virtualized: true; viewportRows: number; height: number };

/**
 * Plans the council repository option list. Selections that fit in the
 * viewport keep their natural-height grouped card; longer selections render
 * through a bounded nested list sized from the first six cells' measured (or
 * Dynamic-Type-estimated) full heights. `measuredRowHeights` already include
 * each cell's separator from `RowGroupItem`'s layout event.
 */
export function councilRepositoryListPlan(
  count: number,
  measuredRowHeights: readonly (number | undefined)[] = []
): CouncilRepositoryListPlan {
  if (count > COUNCIL_REPOSITORY_VISIBLE_ROWS) {
    let height = 0;
    for (let index = 0; index < COUNCIL_REPOSITORY_VISIBLE_ROWS; index += 1) {
      height += measuredRowHeights[index] ?? COUNCIL_REPOSITORY_ROW_DEFAULT_HEIGHT;
    }
    return {
      virtualized: true,
      viewportRows: COUNCIL_REPOSITORY_VISIBLE_ROWS,
      height,
    };
  }
  return { virtualized: false, viewportRows: count, height: null };
}
