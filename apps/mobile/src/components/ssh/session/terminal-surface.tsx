import { TerminalView, type TerminalViewHandle } from '../../../../modules/kilo-ssh/src';
import { type RefObject, useEffect, useMemo, useRef, useState } from 'react';
import { StyleSheet } from 'react-native';

import { useAppUnlocked } from '@/lib/app-unlock-status-context';
import { TERMINAL_BACKGROUND, TERMINAL_THEME } from '@/lib/ssh/terminal-theme';
import { blurShell } from '@/components/ssh/session/terminal-input';

/**
 * DESIGN.md names Roboto Mono for terminal text. It is loaded beside JetBrains
 * Mono in the root layout; the PR diff keeps JetBrains Mono, which is why both
 * families are in the bundle.
 */
const FONT_FAMILY = 'RobotoMono_500Medium';

/** The inset the shell's glyphs stay clear of, matched by the key bar's padding. */
const HORIZONTAL_INSET = 8;

const styles = StyleSheet.create({
  // The package's view is a plain native view, not a NativeWind component, so
  // its height comes from this style rather than a class: without it the view
  // lays out at zero height and draws nothing. The background is painted here
  // as well, so a view that remounts after a reconnect never shows the parent
  // surface through it.
  frame: { flex: 1, backgroundColor: TERMINAL_BACKGROUND, paddingHorizontal: HORIZONTAL_INSET },
});

type TerminalSurfaceProps = Readonly<{
  /** The native byte source the shell writes to. */
  sourceId: string;
  fontSize: number;
  /** Receives the view's handle, which is how input reaches the pty. */
  handleRef: RefObject<TerminalViewHandle | null>;
  onResize?: (cols: number, rows: number) => void;
  onLayout?: () => void;
  onSourceBound?: (sourceId: string) => void;
  onFontSizeChange?: (fontSize: number) => void;
  onLinkPress?: (url: string) => void;
  onTitleChange?: (title: string | null) => void;
  onPasteRequest?: () => void;
  /** A closed shell: `error` is null for a clean remote exit. */
  onClosed?: (error: string | null) => void;
  /**
   * Open the keyboard as soon as the shell is behind this view. The native view
   * waits for its source to bind, so a shell that arrives after the mount still
   * takes focus instead of leaving the terminal idle with no input.
   */
  autoFocus?: boolean;
}>;

/**
 * The native terminal. This file is the one place that renders the package's
 * view, so its colour contract, its inset and the font family have a single
 * owner.
 */
export function TerminalSurface({
  sourceId,
  fontSize,
  handleRef,
  autoFocus,
  onResize,
  onFontSizeChange,
  onLayout,
  onSourceBound,
  onLinkPress,
  onTitleChange,
  onPasteRequest,
  onClosed,
}: TerminalSurfaceProps) {
  const theme = useMemo(() => TERMINAL_THEME, []);
  const appUnlocked = useAppUnlocked();
  const appUnlockedRef = useRef(appUnlocked);
  appUnlockedRef.current = appUnlocked;
  // The native view treats `autoFocus` as a live prop: switching it to true
  // runs its focus routine again. Gate it while locked and grant it only for
  // the first unlocked acquisition, so a lock/unlock cycle blurs the shell
  // without raising the keyboard again.
  const hasBeenUnlockedRef = useRef(appUnlocked);
  const [nativeAutoFocus, setNativeAutoFocus] = useState(autoFocus === true && appUnlocked);

  useEffect(() => {
    if (appUnlocked) {
      if (!hasBeenUnlockedRef.current) {
        hasBeenUnlockedRef.current = true;
        if (autoFocus === true) {
          setNativeAutoFocus(true);
        }
      }
      return;
    }
    setNativeAutoFocus(false);
    void blurShell(handleRef.current);
  }, [appUnlocked, autoFocus, handleRef]);

  // Follow the parent's autofocus request while unlocked (for example when a
  // reconnect finishes), without reviving it on unlock.
  useEffect(() => {
    if (!appUnlockedRef.current) {
      setNativeAutoFocus(false);
      return;
    }
    setNativeAutoFocus(autoFocus === true);
  }, [autoFocus]);

  return (
    <TerminalView
      style={styles.frame}
      ref={instance => {
        handleRef.current = instance;
      }}
      sourceId={sourceId}
      autoFocus={appUnlocked ? nativeAutoFocus : false}
      fontFamily={FONT_FAMILY}
      fontSize={fontSize}
      theme={theme}
      onLayout={onLayout}
      onSourceBound={onSourceBound}
      onResize={size => onResize?.(size.cols, size.rows)}
      onFontSizeChange={onFontSizeChange}
      onLinkPress={onLinkPress}
      onTitleChange={onTitleChange}
      onPasteRequest={onPasteRequest}
      onClosed={notice => onClosed?.(notice.error)}
    />
  );
}
