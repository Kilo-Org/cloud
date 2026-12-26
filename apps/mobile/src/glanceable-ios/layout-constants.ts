import { LAUNCHER_SESSION_URL_PREFIX } from '@/lib/launcher-surfaces';

/**
 * The Approve target the Live Activity layout's button carries.
 *
 * Shared by the press router (`interaction.ts`) and both Live Activity
 * layouts. The layouts are stringified by Babel, so they reference this
 * binding by name and `withGlanceableLayoutConstants` bakes its value into the
 * layout source at registration time.
 */
export const GLANCEABLE_APPROVE_TARGET = 'approve';

// The binding names the stringified `'widget'` layouts reference. Babel
// replaces a `'widget'` function with a template literal of its source, so the
// imported bindings are undefined globals in the widget process; registration
// swaps these names for their current string literals.
const SESSION_URL_TOKEN = 'LAUNCHER_SESSION_URL_PREFIX';
const APPROVE_TARGET_TOKEN = 'GLANCEABLE_APPROVE_TARGET';

/**
 * Resolve the canonical deep-link and Approve-target bindings inside a
 * stringified `'widget'` layout.
 *
 * This is the boundary between two representations of one value: Babel's
 * widget plugin replaces a `'widget'` function with a template literal of its
 * source, so the layout is a string in the app, while a unit test (which runs
 * no widget transform) still holds the real function and evaluates the
 * imported bindings directly. Only the string form carries bindings to swap.
 */
export function withGlanceableLayoutConstants<T>(layout: T): T {
  // eslint-disable-next-line anti-slop/no-runtime-typeof -- the two representations are the contract; see above
  if (typeof layout !== 'string') {
    return layout;
  }
  const patched = layout
    .split(SESSION_URL_TOKEN)
    .join(JSON.stringify(LAUNCHER_SESSION_URL_PREFIX))
    .split(APPROVE_TARGET_TOKEN)
    .join(JSON.stringify(GLANCEABLE_APPROVE_TARGET));
  // eslint-disable-next-line anti-slop/no-chained-type-assertions -- the layout source IS the component to expo-widgets
  return patched as unknown as T;
}
