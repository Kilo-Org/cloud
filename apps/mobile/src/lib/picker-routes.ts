import {
  APP_STACK_FORM_SHEET_ROUTE_SUFFIXES,
  isAppStackFormSheetRouteName,
} from '@/lib/form-sheet-routes';

/**
 * The `(app)` stack's picker sheets, by the pathname expo-router reports while
 * one of them is on top.
 *
 * A picker is a native `formSheet` route presented over the screen that opened
 * it. On Android the presentation is not part of the native fragment stack yet
 * when the sheet is still opening, so a hardware Back that lands in that window
 * is delivered to the screen underneath. These pathnames let that screen tell
 * "a picker of mine is on top" apart from "I am the top" and keep the Back with
 * the picker it belongs to.
 *
 * Derived from the single app-stack form-sheet manifest in
 * `lib/form-sheet-routes.ts`; registering `presentation: 'formSheet'` in
 * `apps/mobile/src/app/(app)/_layout.tsx` is the only place a sheet is added.
 */
export const PICKER_ROUTE_PATHS: readonly string[] = APP_STACK_FORM_SHEET_ROUTE_SUFFIXES.map(
  suffix => `/${suffix.join('/')}`
);

/**
 * The href every opener claims and pushes for the account picker. `hrefKey`
 * serializes the push to this exact text, so both must stay in sync.
 */
export const PR_PICKER = '/(app)/context-picker' as const;

/** Route names as they appear in the navigation state (no leading slash). */
export const PICKER_ROUTE_NAMES: readonly string[] = APP_STACK_FORM_SHEET_ROUTE_SUFFIXES.map(
  suffix => suffix.join('/')
);

export function isPickerRoutePath(pathname: string | null | undefined): boolean {
  return isAppStackFormSheetRouteName(pathname);
}

type RouteStackState = {
  index?: number;
  routes?: { name?: string }[];
};

/**
 * Whether a picker is the top route of a stack's navigation state.
 *
 * Read from the navigation state at the moment a removal is refused, not from a
 * render: during the picker's opening window the screen under it has not
 * re-rendered yet, but the pushed picker is already in the state.
 */
export function pickerRouteOnTop(state: RouteStackState | undefined): boolean {
  const index = state?.index ?? (state?.routes?.length ?? 0) - 1;
  return isAppStackFormSheetRouteName(state?.routes?.[index]?.name);
}
