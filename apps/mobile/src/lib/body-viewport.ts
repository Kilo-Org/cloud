/**
 * The smallest body viewport a screen keeps on screen.
 *
 * A reserved band — the tab bar's height, or the IME occlusion while the
 * keyboard is up — is a margin or a pad on a `flex-1` frame. A window shorter
 * than the band therefore leaves the frame zero points tall: nothing below the
 * header renders, nothing can be scrolled, and the body reads as blank with no
 * rows, skeleton, empty state or error to explain it. In that window the screen
 * gives up part of the band instead: the lowest `MIN_BODY_VIEWPORT` points of
 * the viewport can then sit under the translucent bar or the keyboard, which is
 * the lesser cost. Any window that can afford the whole band keeps it unchanged.
 *
 * Both reservations read this one floor, so they cannot drift apart:
 * `@/components/tab-screen` clamps its scroll frame by it, and
 * `@/components/agents/owned-keyboard-lift` clamps the keyboard pad by it.
 */
export const MIN_BODY_VIEWPORT = 88;

/**
 * A body frame height and the window it was measured in.
 *
 * The height alone cannot bound the band: a rotation replaces the window with a
 * shorter one, and the frame's new height arrives from a layout pass that runs
 * after the first post-rotation render. A height measured in the previous
 * window therefore says nothing about the room this window leaves.
 */
export type FrameMeasurement = {
  /** The body frame's laid-out height, in points. */
  height: number;
  /** The window height the frame was laid out in. */
  windowHeight: number;
};

/**
 * The band a body frame reserves, clamped so the body keeps `MIN_BODY_VIEWPORT`.
 *
 * `measured` is `null` before the first layout, and holds the window it belongs
 * to after it. The band is a margin or pad outside the frame's laid-out height,
 * so measuring it cannot feed back into the value being clamped.
 *
 * Cases, in order:
 *
 * - No band: nothing to reserve.
 * - No measurement yet: reserve the whole band. The frame has not been laid out
 *   in any window, so there is no room to compare against, and the band is the
 *   current window's own.
 * - A measurement from another window: release the band for this render. The
 *   height it carries belongs to a window this screen no longer has, and a band
 *   taller than the new frame fills the body — the list then draws nothing at
 *   all, with no rows, skeleton, empty state or error. The layout pass that
 *   follows reports the new height, and the next render clamps against it, so
 *   the body shows its rows for the frame between, with the lowest points under
 *   the keyboard until the band returns.
 * - Otherwise: reserve the band up to the room that keeps the viewport floor.
 */
export function clampReservedBand(
  band: number,
  measured: FrameMeasurement | null,
  windowHeight: number
): number {
  'worklet';
  if (band <= 0) {
    return 0;
  }
  if (measured === null) {
    return band;
  }
  if (measured.windowHeight !== windowHeight) {
    return 0;
  }
  return Math.min(band, Math.max(0, measured.height - MIN_BODY_VIEWPORT));
}
