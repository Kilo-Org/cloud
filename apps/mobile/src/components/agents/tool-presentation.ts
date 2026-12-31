import { BUILT_IN_TOOL_CATALOG, type ToolPresentationKind } from './tool-label-keys';

export type { ToolPresentationKind } from './tool-label-keys';

type BuiltInToolPresentationKind = ToolPresentationKind | 'generic';

type BuiltInToolCatalog = typeof BUILT_IN_TOOL_CATALOG;

type CanonicalToolId = {
  [K in keyof BuiltInToolCatalog]: BuiltInToolCatalog[K] extends { canonical: true } ? K : never;
}[keyof BuiltInToolCatalog];

/**
 * One representative tool name for each presentation kind, derived from the
 * single built-in tool catalog.
 */
export const CANONICAL_TOOL_NAMES: readonly CanonicalToolId[] = Object.entries(
  BUILT_IN_TOOL_CATALOG
)
  .filter(([, entry]) => 'canonical' in entry && entry.canonical)
  .map(([id]) => id as CanonicalToolId);

export type CanonicalToolName = CanonicalToolId;

export function getToolPresentationKind(tool: string): ToolPresentationKind | undefined {
  if (!Object.hasOwn(BUILT_IN_TOOL_CATALOG, tool)) {
    return undefined;
  }
  const entry = BUILT_IN_TOOL_CATALOG[tool as keyof BuiltInToolCatalog];
  return 'presentation' in entry ? entry.presentation : undefined;
}

export function resolveToolPresentationKind(tool: string): BuiltInToolPresentationKind {
  return getToolPresentationKind(tool) ?? 'generic';
}

export type ResultRowsKind = 'grep' | 'glob' | 'list';

/** Canonical result-row kind for tools that render as result rows. */
export function getResultRowsKind(tool: string): ResultRowsKind | undefined {
  const kind = getToolPresentationKind(tool);
  return kind === 'glob' || kind === 'grep' || kind === 'list' ? kind : undefined;
}

/** Whether a non-patch result-row part owns the detail viewport. */
export function ownsResultRowsViewport(tool: string, rows: number, hasPatch: boolean): boolean {
  return !hasPatch && rows > 0 && getResultRowsKind(tool) !== undefined;
}
