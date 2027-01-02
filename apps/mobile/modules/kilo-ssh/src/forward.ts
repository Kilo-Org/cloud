import {
  type ForwardConfig,
  type NativeForwardConfig,
  type NativeForwardStart,
} from './ReactNativeSsh.types';
import ReactNativeSsh from './ReactNativeSshModule';
import { guard } from './errors';

export type { ForwardConfig };

/**
 * A running forward. `stop` closes the listener: a local forward also aborts
 * its already-accepted connections, while a remote forward withdraws the
 * server listener and leaves already-accepted connections running.
 */
export type Forward = {
  /** The native listener id, which matches the registry entry across runtimes. */
  readonly forwardId: string;
  /** The port data actually reaches. */
  port: number;
  stop: () => Promise<void>;
};

const DEFAULT_BIND_HOST = '127.0.0.1';

/** Listens on the device and reaches `destHost:destPort` from the server. */
export function startLocalForward(sessionId: string, config: ForwardConfig): Promise<Forward> {
  return track(() => ReactNativeSsh.startLocalForward(sessionId, nativeConfig(config)));
}

/** Asks the server to listen and delivers connections to the device. */
export function startRemoteForward(sessionId: string, config: ForwardConfig): Promise<Forward> {
  return track(() => ReactNativeSsh.startRemoteForward(sessionId, nativeConfig(config)));
}

async function track(start: () => Promise<NativeForwardStart>): Promise<Forward> {
  const forward = await guard(start);

  return {
    forwardId: forward.forwardId,
    port: forward.port,
    stop: () => guard(() => ReactNativeSsh.stopForward(forward.forwardId)),
  };
}

function nativeConfig(config: ForwardConfig): NativeForwardConfig {
  return {
    bindHost: config.bindHost ?? DEFAULT_BIND_HOST,
    bindPort: config.bindPort ?? 0,
    destHost: config.destHost,
    destPort: config.destPort,
  };
}
