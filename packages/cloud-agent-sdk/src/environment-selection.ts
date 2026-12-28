/**
 * Canonical cloud environment selection state machine shared by web and mobile.
 * One match needs no choice; several need an explicit choice unless one is
 * remembered. `idle` (no repository yet) is a client extension.
 */
export type EnvironmentSelection<TEnvironment extends { id: string }> =
  | { status: 'loading' }
  | { status: 'unknown' }
  | { status: 'none' }
  | { status: 'selected'; environment: TEnvironment; chosen: boolean }
  | { status: 'choose'; environments: TEnvironment[] };

export type EnvironmentSelectionInput<TEnvironment extends { id: string }> =
  | EnvironmentSelection<TEnvironment>
  | { status: 'idle' };

export function selectEnvironment<TEnvironment extends { id: string }>(
  matches: readonly TEnvironment[] | undefined,
  chosenId: string | null,
  isLoading: boolean
): EnvironmentSelection<TEnvironment> {
  if (matches === undefined) return { status: isLoading ? 'loading' : 'unknown' };
  const [only, ...others] = matches;
  if (only === undefined) return { status: 'none' };
  if (others.length === 0) return { status: 'selected', environment: only, chosen: false };
  const chosen = matches.find(environment => environment.id === chosenId);
  return chosen
    ? { status: 'selected', environment: chosen, chosen: true }
    : { status: 'choose', environments: [...matches] };
}

export function selectedEnvironment<TEnvironment extends { id: string }>(
  selection: EnvironmentSelectionInput<TEnvironment>
): TEnvironment | null | undefined {
  if (selection.status === 'none') return null;
  return selection.status === 'selected' ? selection.environment : undefined;
}

/** Loading and unresolved multiple matches block start; unknown does not. */
export function environmentBlocksStart(
  selection: EnvironmentSelectionInput<{ id: string }>
): boolean {
  return selection.status === 'loading' || selection.status === 'choose';
}

/** Only an explicitly chosen environment is sent as `requestedEnvironment`. */
export function requestedEnvironmentForSelection(
  selection: EnvironmentSelectionInput<{ id: string }>
): { id: string } | undefined {
  return selection.status === 'selected' && selection.chosen
    ? { id: selection.environment.id }
    : undefined;
}

/** Only idle and unknown omit `requireEnvironmentChoice`. */
export function requiresEnvironmentChoice(
  selection: EnvironmentSelectionInput<{ id: string }>
): boolean {
  return selection.status !== 'idle' && selection.status !== 'unknown';
}
