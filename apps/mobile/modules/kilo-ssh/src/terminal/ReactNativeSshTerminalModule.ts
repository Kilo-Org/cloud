/* oxlint-disable unicorn/filename-case -- the file name mirrors the Expo native module it loads */
import { requireNativeModule } from 'expo';

import  { type TerminalSize } from './terminal.types';

type Subscription = { remove(): void };

export type NativeFeedSource = {
  readonly sourceId: string;
  feed(bytes: Uint8Array): void;
  close(exitStatus?: number | null, error?: string | null): void;
  addListener(event: 'onInput', listener: (bytes: Uint8Array) => void): Subscription;
  addListener(event: 'onResize', listener: (size: TerminalSize) => void): Subscription;
  removeListener(event: 'onInput', listener: (bytes: Uint8Array) => void): void;
  removeListener(event: 'onResize', listener: (size: TerminalSize) => void): void;
};

export type NativeTerminalModule = {
  createFeedSource(): NativeFeedSource;
};

// oxlint-disable-next-line import/no-default-export -- the Expo module idiom: the default export is the native module itself
export default requireNativeModule<NativeTerminalModule>('ReactNativeSshTerminal');
