import { type ReactNode, useCallback, useState } from 'react';
import { type LayoutChangeEvent, useWindowDimensions, View } from 'react-native';

import { type BodyFrameMeasurement, clampBand } from '@/lib/body-viewport';

/** The frame height the lift last measured, and the window it was measured in. */
export type LiftFrameMeasurement = BodyFrameMeasurement;

/**
 * The pad the body frame takes for `occlusion`: the whole band while the frame
 * can afford it, and never more than the room that keeps `MIN_BODY_VIEWPORT`.
 * Shared with the tab screen's frame clamp through `@/lib/body-viewport`.
 */
export { clampBand as clampLiftPad };

type LayoutHandler = (event: LayoutChangeEvent) => void;

/** What a screen needs to reserve this keyboard band. */
export type KeyboardLiftFrame = {
  /** The pad the body frame takes for the band the screen's own input raised. */
  pad: number;
  /** The frame's layout reporter; pass it as the lift's `onLayout`. */
  handleLayout: LayoutHandler;
};

type OwnedKeyboardLiftProps = {
  pad: KeyboardLiftFrame['pad'];
  onLayout: LayoutHandler;
  children: ReactNode;
};

/**
 * The keyboard band a screen's body frame reserves, clamped so the body keeps a
 * viewport.
 *
 * The screen reads the pad itself, in the same render that writes it, so a
 * caller that reserves the same band elsewhere (the Agents list's floating
 * action button) cannot fall a commit behind the pad the body actually gave up.
 *
 * A keyboard height belongs to the window geometry it was measured in, and a
 * rotation replaces that geometry with a much shorter one — an iPhone's
 * landscape window is shorter than its own portrait keyboard. An unclamped pad
 * then fills the whole body and the list renders nothing, with no rows,
 * skeleton, empty state or error to explain it. The clamp keeps
 * `MIN_BODY_VIEWPORT` points of body, and drops a measurement taken in another
 * window rather than trusting it for the render the rotation produces (see
 * `@/lib/body-viewport` and `clampLiftPad`).
 */
export function useKeyboardLiftPad(occlusion: number): KeyboardLiftFrame {
  const { height: windowHeight } = useWindowDimensions();
  const [measured, setMeasured] = useState<LiftFrameMeasurement | null>(null);
  const handleLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const { height } = event.nativeEvent.layout;
      setMeasured(previous =>
        previous?.height === height && previous.windowHeight === windowHeight
          ? previous
          : { height, windowHeight }
      );
    },
    [windowHeight]
  );
  return { pad: clampBand(occlusion, measured, windowHeight), handleLayout };
}

/**
 * The body frame that clears this screen's own keyboard.
 *
 * A plain view writes `paddingBottom` on every render. The library's keyboard
 * container it replaces dropped its animated style when `enabled` turned false,
 * and the property that style last applied stayed on the native view: after the
 * search keyboard closed, the body kept its keyboard-height pad until the screen
 * remounted, so the list ended above the tab bar with a dead band below it.
 * Writing the pad always, 0 included, leaves no stale value to restore.
 *
 * Ownership still gates the band, so a keyboard another screen raised pads
 * nothing here (see `useOwnedKeyboard`), and `useKeyboardLiftPad` supplies the
 * clamp.
 */
export function OwnedKeyboardLift({ pad, onLayout, children }: Readonly<OwnedKeyboardLiftProps>) {
  return (
    <View className="flex-1" style={{ paddingBottom: pad }} onLayout={onLayout}>
      {children}
    </View>
  );
}
