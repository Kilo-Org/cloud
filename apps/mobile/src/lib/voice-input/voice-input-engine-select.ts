import { type VoiceInputNative, type VoiceInputNativeEvent } from './voice-input-controller';
import { type VoiceInputEngineName } from './voice-input-engine-mode';

/**
 * Compose the OS recogniser and the gateway transcription engine behind the
 * single `VoiceInputNative` the controller consumes. `start()` reads the
 * choice and pins the session to that engine: start, stop, abort and event
 * forwarding stay with it for the session's whole life, and there is no
 * fallback. The permission and capability probes take no session, so they
 * follow the live preference and can reach the engine that does not own it.
 */
export function createSelectingVoiceInputNative(
  engines: Record<VoiceInputEngineName, VoiceInputNative>,
  getEngine: () => VoiceInputEngineName
): VoiceInputNative {
  type AnyVoiceInputListener = (event: VoiceInputNativeEvent[keyof VoiceInputNativeEvent]) => void;
  const listeners = new Map<keyof VoiceInputNativeEvent, Set<AnyVoiceInputListener>>();

  const forward = <K extends keyof VoiceInputNativeEvent>(
    event: K,
    payload: VoiceInputNativeEvent[K]
  ): void => {
    const set = listeners.get(event);
    if (!set) {
      return;
    }
    for (const listener of set) {
      listener(payload);
    }
  };

  /** The engine owning the current session and its listeners, or null between sessions. */
  type EngineSession = {
    engine: VoiceInputEngineName;
    subscriptions: { remove(): void }[];
  };
  let session: EngineSession | null = null;

  const closeSession = (target?: EngineSession): void => {
    if (!session || (target && session !== target)) {
      return;
    }
    const closing = session;
    session = null;
    for (const subscription of closing.subscriptions) {
      subscription.remove();
    }
  };

  /** Attach to one engine for the session; events from the idle engine are dropped. */
  const subscribeEngine = (name: VoiceInputEngineName): EngineSession => {
    const engine = engines[name];
    const next: EngineSession = { engine: name, subscriptions: [] };
    const isActive = (): boolean => session === next;
    next.subscriptions.push(
      engine.addListener('start', () => {
        if (isActive()) {
          forward('start', null);
        }
      }),
      engine.addListener('transcribing', () => {
        if (isActive()) {
          forward('transcribing', null);
        }
      }),
      engine.addListener('progress', () => {
        if (isActive()) {
          forward('progress', null);
        }
      }),
      engine.addListener('result', event => {
        if (isActive()) {
          forward('result', event);
        }
      }),
      engine.addListener('nomatch', () => {
        if (isActive()) {
          forward('nomatch', null);
        }
      }),
      engine.addListener('error', event => {
        if (isActive()) {
          forward('error', event);
        }
      }),
      engine.addListener('end', () => {
        if (!isActive()) {
          return;
        }
        forward('end', null);
        closeSession(next);
      })
    );
    return next;
  };

  return {
    addListener(event, listener) {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      const boxed = listener as AnyVoiceInputListener;
      set.add(boxed);
      return {
        remove: (): void => {
          listeners.get(event)?.delete(boxed);
        },
      };
    },
    getPermissions: async () => {
      const permission = await engines[getEngine()].getPermissions();
      return permission;
    },
    requestPermissions: async () => {
      const permission = await engines[getEngine()].requestPermissions();
      return permission;
    },
    isRecognitionAvailable: () => engines[getEngine()].isRecognitionAvailable(),
    supportsContinuousRecognition: () => engines[getEngine()].supportsContinuousRecognition(),
    supportsOnDevice: () => engines[getEngine()].supportsOnDevice(),
    start: options => {
      closeSession();
      const name = getEngine();
      session = subscribeEngine(name);
      try {
        engines[name].start(options);
      } catch (error) {
        closeSession();
        throw error;
      }
    },
    stop: () => {
      if (!session) {
        return;
      }
      engines[session.engine].stop();
    },
    abort: () => {
      if (!session) {
        return;
      }
      engines[session.engine].abort();
    },
  };
}
