import { useFocusEffect } from 'expo-router';
import { useCallback, useState } from 'react';
import { useKeyboardState } from 'react-native-keyboard-controller';

type KeyboardSnapshot = { isVisible: boolean; height: number };

const selectNoOcclusion = (): number => 0;
const selectVisibleHeight = (state: KeyboardSnapshot): number =>
  state.isVisible ? state.height : 0;

/**
 * The keyboard this screen's own input raised.
 *
 * A pushed screen's keyboard is still closing when this screen regains focus.
 * Reading that keyboard padded the body for the length of the close, so the
 * centered content moved down after the back transition. The screen owns the
 * keyboard only while its own input holds focus, so a keyboard another screen
 * raised is never read, and a hide and re-show that keeps the input focused
 * (Android Back, then a tap on the field) stays owned. Leaving the screen also
 * releases the claim, because the input can keep focus without emitting blur;
 * iOS emits focus again when it restores the field on return.
 */
export function useOwnedKeyboard() {
  const [owned, setOwned] = useState(false);
  const occlusion = useKeyboardState(owned ? selectVisibleHeight : selectNoOcclusion);
  const handleInputFocus = useCallback(() => {
    setOwned(true);
  }, []);
  const handleInputBlur = useCallback(() => {
    setOwned(false);
  }, []);
  useFocusEffect(useCallback(() => handleInputBlur, [handleInputBlur]));
  return {
    owned,
    occlusion: owned ? occlusion : 0,
    handleInputFocus,
    handleInputBlur,
  };
}
