import { Context, Effect } from 'effect';

import { type ChatFlagName } from './chat-flag';

/**
 * The per-chat switches a tool call must obey while it runs.
 *
 * A session's tool list is frozen for the life of the session, so turning web
 * search or the Kilo tools off while an answer is still arriving cannot remove
 * the tool from the running session. The gate reads the chat's live flag state
 * instead, and tells an in-flight call when the switch goes off, so a disabled
 * tool refuses new calls and interrupts the one already on the wire.
 */
export type ChatToolGate = {
  readonly webSearchEnabled: () => boolean;
  readonly kiloToolsEnabled: () => boolean;
  /** Registers a listener for the flag being turned off; the answer unsubscribes. */
  readonly onRevoked: (flag: ChatFlagName, listener: () => void) => () => void;
};

/**
 * The gate of the chat whose tools are running. Tools are shared by every
 * chat, so the registry gives each session its chat's gate when it opens,
 * which both the answering stream and the SDK's background rounds inherit.
 * Outside a chat session there is none and a tool is not tied to a chat switch.
 */
export const chatToolGate = Context.Reference<ChatToolGate | undefined>('kilo/chatToolGate', {
  defaultValue: () => undefined,
});

/** Whether a chat still allows the tool group, or no chat gate applies. */
export function toolEnabled(gate: ChatToolGate | undefined, flag: ChatFlagName): boolean {
  if (gate === undefined) {
    return true;
  }
  return flag === 'webSearch' ? gate.webSearchEnabled() : gate.kiloToolsEnabled();
}

type RevocationRegistration = {
  fired: boolean;
  unsubscribe: () => void;
};

/**
 * Runs a tool call only while the chat still allows its group, and stops it as
 * soon as the group is turned off. Returns undefined when the group was already
 * off or was revoked while the call ran. The revocation race uses a callback
 * and `raceFirst` so it works on runtimes without `AbortSignal.any`.
 */
export function raceWithRevocation<A, E>(
  flag: ChatFlagName,
  effect: Effect.Effect<A, E>
): Effect.Effect<A | undefined, E> {
  return Effect.gen(function* gated() {
    const gate = yield* chatToolGate;
    if (gate === undefined) {
      return yield* effect;
    }
    if (!toolEnabled(gate, flag)) {
      return undefined;
    }
    const revoked = Effect.callback<undefined>(resume => {
      const registration: RevocationRegistration = {
        fired: false,
        unsubscribe: () => undefined,
      };
      registration.unsubscribe = gate.onRevoked(flag, () => {
        registration.fired = true;
        registration.unsubscribe();
        resume(Effect.succeed(undefined));
      });
      if (registration.fired) {
        registration.unsubscribe();
      }
      return Effect.sync(() => {
        registration.unsubscribe();
      });
    });
    return yield* Effect.raceFirst(effect, revoked.pipe(Effect.as(undefined)));
  });
}
