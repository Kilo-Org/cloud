import { requireNativeView } from 'expo';
import { forwardRef, type Ref, useMemo } from 'react';

import {
  type NativeTerminalViewProps,
  type TerminalViewHandle,
  type TerminalViewProps,
} from './terminal.types';
import { resolveTheme } from './theme';

const NativeTerminalView = requireNativeView<
  NativeTerminalViewProps & { ref?: Ref<TerminalViewHandle> }
>('ReactNativeSshTerminal', 'ReactNativeSshTerminalView');

export const TerminalView = forwardRef<TerminalViewHandle, TerminalViewProps>(function TerminalView(
  {
    sourceId,
    onSourceBound,
    autoFocus,
    fontFamily,
    fontSize,
    theme,
    cursorStyle,
    onResize,
    onLinkPress,
    onBell,
    onTitleChange,
    onSelectionChange,
    onFontSizeChange,
    onPasteRequest,
    onClosed,
    ...viewProps
  },
  ref
) {
  const nativeTheme = useMemo(() => resolveTheme(theme), [theme]);

  return (
    <NativeTerminalView
      {...viewProps}
      ref={ref}
      sourceId={sourceId}
      autoFocus={autoFocus ?? false}
      fontFamily={fontFamily}
      fontSize={fontSize}
      cursorStyle={cursorStyle}
      theme={nativeTheme}
      onResize={
        onResize &&
        (event => {
          onResize(event.nativeEvent);
        })
      }
      onSourceBound={
        onSourceBound &&
        (event => {
          onSourceBound(event.nativeEvent.sourceId);
        })
      }
      onLinkPress={
        onLinkPress &&
        (event => {
          onLinkPress(event.nativeEvent.url);
        })
      }
      onBell={onBell}
      onTitleChange={
        onTitleChange &&
        (event => {
          onTitleChange(event.nativeEvent.title);
        })
      }
      onSelectionChange={
        onSelectionChange &&
        (event => {
          onSelectionChange(event.nativeEvent.selecting);
        })
      }
      onFontSizeChange={
        onFontSizeChange &&
        (event => {
          onFontSizeChange(event.nativeEvent.fontSize);
        })
      }
      onPasteRequest={onPasteRequest}
      onClosed={
        onClosed &&
        (event => {
          onClosed(event.nativeEvent);
        })
      }
    />
  );
});
