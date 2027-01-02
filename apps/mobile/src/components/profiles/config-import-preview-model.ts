/**
 * Pure view-model for the profile config-import sheet.
 *
 * No React and no React Native imports. The sheet renders these rows and sends
 * `importSelectionRequest` straight to `applyConfigImport`, which is why the
 * section ids and the selection live here rather than in the component.
 */

import { IMPORT_CATEGORIES, type ImportCategory } from '@kilocode/app-shared/agent-profile';
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';

type RouterOutputs = inferRouterOutputs<MobileRouter>;

/**
 * The server preview this sheet renders, taken from the procedure that
 * produces it. A change to the contract then reaches the sheet's rows instead
 * of drifting behind a restated shape; the type-only import adds no runtime.
 */
export type ImportPreviewInput = RouterOutputs['agentProfiles']['previewConfigImport'];

/** One category's diff, as `previewConfigImport` reports it. */
type CategoryDiff<C extends ImportCategory> = ImportPreviewInput[C];

/** One definition inside a category's diff. */
type CategoryItem<C extends ImportCategory> = CategoryDiff<C>['added'][number]['item'];

/** Whether the reader keeps each category of the preview. */
export type ImportSelection = Record<ImportCategory, boolean>;

/** One formatted field-level difference inside a changed definition. */
type ImportFieldChangeView = Readonly<{
  field: string;
  before: string;
  after: string;
}>;

/** The maximum number of field diffs the sheet shows on one row. */
export const MAX_VISIBLE_FIELD_CHANGES = 8;

/** One preview row: what the archive would add or change. */
export type ImportCategoryView = Readonly<{
  category: ImportCategory;
  /** The section's copy key: the shared `profiles.*` title for the collection. */
  titleKey: string;
  items: readonly Readonly<{
    id: string;
    label: string;
    status: 'added' | 'changed';
    /** Whether a disabled definition becomes enabled again. */
    reactivates: boolean;
    /** Field-level differences, minus the redundant `enabled` reactivation entry. */
    changes: readonly ImportFieldChangeView[];
  }>[];
}>;

/** One issue the server reported for the archive or the config inside it. */
export type ImportIssueView = Readonly<{
  severity: 'error' | 'warning';
  message: string;
}>;

const MAX_DIFF_VALUE_LENGTH = 80;
const DIFF_WINDOW_LEADING_CONTEXT = 20;

type FieldChangeInput = Readonly<{
  field: string;
  before: unknown;
  after: unknown;
}>;

function isRecord(value: unknown): value is Record<string, unknown> {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- field-change snapshots arrive as arbitrary JSON values; the object shape is only knowable at runtime
  return typeof value === 'object' && value !== null;
}

function isReactivated(before: unknown, after: unknown): boolean {
  return (
    isRecord(before) &&
    isRecord(after) &&
    'enabled' in before &&
    'enabled' in after &&
    before.enabled === false &&
    after.enabled === true
  );
}

function stringifyJson(value: unknown): string | undefined {
  // `JSON.stringify` returns undefined for values it omits, which its
  // TypeScript declaration does not reflect.
  return JSON.stringify(value);
}

function stringifyDisplayValue(value: unknown): string {
  try {
    const serialized = stringifyJson(value);
    if (serialized !== undefined) {
      return serialized;
    }
  } catch {
    // Values JSON cannot serialize, such as BigInt or cyclic records, still
    // need a readable row instead of breaking the whole preview.
  }
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- decoded JSON has no scalar types left here; keep the fallback total for unusual callers
  if (typeof value === 'symbol' || typeof value === 'bigint') {
    return String(value);
  }
  return 'null';
}

function escapeValue(value: unknown): string {
  if (value === null || value === undefined) {
    return 'null';
  }
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- field-change values are decoded JSON, so string vs object must be distinguished at runtime
  if (typeof value === 'string') {
    if (value === '') {
      return '""';
    }
    return value.replaceAll('\r', '\\r').replaceAll('\n', '\\n');
  }
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- field-change values are decoded JSON, so scalar vs object must be distinguished at runtime
  if (typeof value === 'boolean' || typeof value === 'number') {
    return String(value);
  }
  return stringifyDisplayValue(value);
}

function windowPair(before: string, after: string) {
  if (before.length <= MAX_DIFF_VALUE_LENGTH && after.length <= MAX_DIFF_VALUE_LENGTH) {
    return { before, after };
  }
  let divergence = 0;
  while (
    divergence < before.length &&
    divergence < after.length &&
    before[divergence] === after[divergence]
  ) {
    divergence += 1;
  }
  const start = Math.max(0, divergence - DIFF_WINDOW_LEADING_CONTEXT);
  const windowValue = (value: string): string => {
    if (value.length <= MAX_DIFF_VALUE_LENGTH) {
      return value;
    }
    const slice = value.slice(start, start + MAX_DIFF_VALUE_LENGTH);
    const prefix = start > 0 ? '…' : '';
    const suffix = start + MAX_DIFF_VALUE_LENGTH < value.length ? '…' : '';
    return `${prefix}${slice}${suffix}`;
  };
  return { before: windowValue(before), after: windowValue(after) };
}

function formatFieldChange(change: FieldChangeInput): ImportFieldChangeView {
  const before = escapeValue(change.before);
  const after = escapeValue(change.after);
  const windowed = windowPair(before, after);
  return { field: change.field, before: windowed.before, after: windowed.after };
}

function toView<C extends ImportCategory>({
  category,
  titleKey,
  diff,
  label,
}: Readonly<{
  category: C;
  titleKey: string;
  diff: CategoryDiff<C>;
  label: (item: CategoryItem<C>) => string;
}>): ImportCategoryView {
  return {
    category,
    titleKey,
    items: [
      ...diff.added.map(entry => ({
        id: entry.id,
        label: label(entry.item),
        status: 'added' as const,
        reactivates: false,
        changes: [] as readonly ImportFieldChangeView[],
      })),
      ...diff.changed.map(entry => {
        const reactivates = isReactivated(entry.before, entry.after);
        return {
          id: entry.id,
          label: label(entry.after),
          status: 'changed' as const,
          reactivates,
          changes: entry.changes
            .filter(
              change =>
                !(
                  reactivates &&
                  change.field === 'enabled' &&
                  change.before === false &&
                  change.after === true
                )
            )
            .map(change => formatFieldChange(change)),
        };
      }),
    ],
  };
}

/**
 * The preview as the sheet lists it. A category with nothing to import is
 * dropped, so the sheet never renders an empty section; `hasImportableItems`
 * then says whether anything is left to import at all.
 */
export function importCategoryViews(preview: ImportPreviewInput): ImportCategoryView[] {
  return IMPORT_CATEGORIES.map(category => {
    switch (category) {
      case 'agents': {
        return toView({
          category,
          titleKey: 'common.agents',
          diff: preview.agents,
          label: item => item.slug,
        });
      }
      case 'commands': {
        return toView({
          category,
          titleKey: 'profiles.slashCommands.title',
          diff: preview.commands,
          label: item => item.name,
        });
      }
      case 'skills': {
        return toView({
          category,
          titleKey: 'profiles.skillsTitle',
          diff: preview.skills,
          label: item => item.name,
        });
      }
      case 'instructions': {
        return toView({
          category,
          titleKey: 'profiles.instructionsTitle',
          diff: preview.instructions,
          label: item => item.name,
        });
      }
      default: {
        const exhaustive: never = category;
        throw new Error(`Unexpected import category: ${String(exhaustive)}`);
      }
    }
  }).filter(section => section.items.length > 0);
}

/** Whether the archive holds anything this profile does not already have. */
export function hasImportableItems(views: readonly ImportCategoryView[]): boolean {
  return views.length > 0;
}

/** Every section with something to import starts selected, the way the web does. */
export function defaultImportSelection(views: readonly ImportCategoryView[]) {
  const selection = Object.fromEntries(
    IMPORT_CATEGORIES.map(category => [category, false])
  ) as ImportSelection;
  for (const section of views) {
    selection[section.category] = true;
  }
  return selection;
}

/** How many definitions the current selection imports. */
export function selectedImportCount(
  views: readonly ImportCategoryView[],
  selection: ImportSelection
): number {
  return views.reduce(
    (total, section) => total + (selection[section.category] ? section.items.length : 0),
    0
  );
}

/** The labels of selected definitions the import would re-enable. */
export function selectedReactivatedLabels(
  views: readonly ImportCategoryView[],
  selection: ImportSelection
): string[] {
  return views.flatMap(section =>
    selection[section.category]
      ? section.items.filter(item => item.reactivates).map(item => item.label)
      : []
  );
}

/** How many of the selected definitions replace an existing cloud definition. */
export function selectedOverwriteCount(
  views: readonly ImportCategoryView[],
  selection: ImportSelection
): number {
  return views.reduce(
    (total, section) =>
      total +
      (selection[section.category]
        ? section.items.filter(item => item.status === 'changed').length
        : 0),
    0
  );
}

/** The id lists `applyConfigImport` takes for the current selection. */
export function importSelectionRequest(
  views: readonly ImportCategoryView[],
  selection: ImportSelection
) {
  const idsFor = (category: ImportCategory): string[] =>
    views
      .filter(section => section.category === category && selection[category])
      .flatMap(section => section.items.map(item => item.id));
  return Object.fromEntries(
    IMPORT_CATEGORIES.map(category => [category, idsFor(category)])
  ) as Record<ImportCategory, string[]>;
}

/** The server's archive and config issues, in the order it reported them. */
export function importIssueViews(preview: ImportPreviewInput): ImportIssueView[] {
  return preview.issues.map(issue => ({ severity: issue.severity, message: issue.message }));
}
