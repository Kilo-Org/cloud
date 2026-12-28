/**
 * Every route the app presents with `useFormSheetScreenOptions()`, as the
 * trailing segments of its route path (`[id]` and `[session-id]` are the
 * dynamic patterns `useSegments` reports), grouped by the layout that declares
 * them.
 *
 * The app-stack group is the one canonical manifest for the app stack's
 * sheets: `picker-routes.ts` derives its route metadata from it instead of
 * keeping a second list that can drift from `apps/mobile/src/app/(app)/_layout.tsx`.
 * The newer nested stacks keep their own group because they declare their
 * sheets relative to their own layout directories.
 *
 * Lives apart from the `react-native`-importing `form-sheet.ts` so the pure
 * node test project can read it. The `form sheet route declarations` suite in
 * `tab-press.test.ts` reads every layout that passes the options hook to a
 * screen and fails when a declared sheet route is missing here.
 */
export const APP_STACK_FORM_SHEET_ROUTE_SUFFIXES = [
  ['agent-chat', 'model-picker'],
  ['agent-chat', 'repo-picker'],
  ['agent-chat', 'branch-picker'],
  ['agent-chat', 'mode-picker'],
  ['agent-chat', 'instance-picker'],
  ['agent-chat', 'folder-picker'],
  ['agent-chat', 'profile-picker'],
  ['ssh', 'prompt', '[session-id]'],
  ['context-picker'],
  ['todos', 'list-settings'],
  ['share-gate'],
  ['bitbucket-connect'],
  ['language-picker'],
  ['transcription-model-picker'],
  ['voice-language-picker'],
] as const satisfies readonly (readonly string[])[];

const NESTED_LAYOUT_FORM_SHEET_ROUTE_SUFFIXES = [
  ['organization', 'invite-member'],
  ['organization', 'member-child-orgs'],
  ['organization', 'member-limit'],
  ['dismiss', '[id]'],
  ['filter'],
  ['comment-composer'],
  ['conversation-comment'],
  ['comment-edit'],
  ['review-submit'],
  ['merge'],
  ['file-navigator'],
] as const satisfies readonly (readonly string[])[];

export const FORM_SHEET_ROUTE_SUFFIXES: readonly (readonly string[])[] = [
  ...APP_STACK_FORM_SHEET_ROUTE_SUFFIXES,
  ...NESTED_LAYOUT_FORM_SHEET_ROUTE_SUFFIXES,
];

/** Is the route these segments point at presented as a form sheet? */
export function isFormSheetRoute(segments: readonly string[]): boolean {
  return FORM_SHEET_ROUTE_SUFFIXES.some(suffix => matchesSuffix(segments, suffix));
}

/**
 * Is a route name (or path) one of the app stack's form sheets? Dynamic
 * segments in the manifest match both the pattern expo-router registers and a
 * concrete value in the navigation state.
 */
export function isAppStackFormSheetRouteName(name: string | null | undefined): boolean {
  if (name === null || name === undefined) {
    return false;
  }
  const queryStart = name.indexOf('?');
  const path = queryStart === -1 ? name : name.slice(0, queryStart);
  return APP_STACK_FORM_SHEET_ROUTE_SUFFIXES.some(suffix => matchesSuffix(path.split('/'), suffix));
}

/**
 * The route segments a presented form sheet covers: the sheet's own screen
 * removed, so a rule that decides something about the screen beneath the sheet
 * reads that screen instead of the sheet. A sheet is a screen of the stack it
 * opens in, and `useSegments` reports the stack's path to it, so the covered
 * route is the segments with the trailing sheet screen dropped — one segment,
 * whichever stack the sheet belongs to. The profile stack's organization sheets
 * (`organization/invite-member`) and the app stack's chat pickers
 * (`agent-chat/model-picker`) both cover the screen their route is appended to
 * or replaces. A route that is not a form sheet comes back unchanged.
 */
export function segmentsBeneathFormSheet(segments: readonly string[]): readonly string[] {
  return isFormSheetRoute(segments) ? segments.slice(0, -1) : segments;
}

/**
 * Is the route a persisted href names presented as a form sheet?
 *
 * A stored href carries the concrete value of every dynamic segment
 * (`dismiss/<uuid>`) and the layout groups in the path, while the suffix list
 * names the pattern, so a pattern segment matches any value.
 */
export function isFormSheetRouteHref(href: string): boolean {
  const queryStart = href.indexOf('?');
  const path = queryStart === -1 ? href : href.slice(0, queryStart);
  return FORM_SHEET_ROUTE_SUFFIXES.some(suffix => matchesSuffix(path.split('/'), suffix));
}

function matchesSuffix(segments: readonly string[], suffix: readonly string[]): boolean {
  const tail = segments.slice(-suffix.length);
  return (
    tail.length === suffix.length &&
    tail.every(
      (segment, index) => suffix[index]?.startsWith('[') === true || segment === suffix[index]
    )
  );
}
