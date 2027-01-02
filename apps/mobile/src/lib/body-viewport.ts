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
 * Both reservations read this one number, so they cannot drift apart:
 * `@/components/tab-screen` clamps its scroll frame by it, and
 * `@/components/agents/owned-keyboard-lift` clamps the keyboard pad by it.
 */
export const MIN_BODY_VIEWPORT = 88;

/**
 * The room a frame last measured, and the window it was measured in.
 *
 * The height alone cannot bound a reserved band: a rotation replaces the window
 * with a shorter one, and the frame's new height arrives from a layout pass that
 * runs after the first post-rotation render. A height measured in the previous
 * window therefore says nothing about the room this window leaves.
 */
export type BodyFrameMeasurement = {
  /** The frame's measured room, in points. */
  height: number;
  /** The window height the frame was measured in. */
  windowHeight: number;
};

/**
 * The band a frame reserves, clamped so the body keeps `MIN_BODY_VIEWPORT`.
 *
 * Three cases, in order:
 *
 * - No band: nothing to reserve.
 * - No measurement yet: reserve the whole band. The frame has not been laid out
 *   in any window, so there is no room to compare against, and the band the
 *   keyboard just raised is the current window's own.
 * - A measurement from another window: release the band for this render. The
 *   height it carries belongs to a window this screen no longer has, and a band
 *   taller than the new frame fills the body — the list then draws nothing at
 *   all. The layout pass that follows reports the new height, and the next render
 *   clamps against it.
 */
export function clampBand(
  reservedBand: number,
  measured: BodyFrameMeasurement | null,
  windowHeight: number
): number {
  'worklet';
  if (reservedBand <= 0) {
    return 0;
  }
  if (measured === null) {
    return reservedBand;
  }
  if (measured.windowHeight !== windowHeight) {
    return 0;
  }
  return Math.min(reservedBand, Math.max(0, measured.height - MIN_BODY_VIEWPORT));
}
