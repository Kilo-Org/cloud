import type * as SentryReactNative from '@sentry/react-native';
import { type GlanceableAgentsSnapshot } from '@kilocode/app-shared/glanceable-agents-snapshot';
import { type LiveActivity } from 'expo-widgets';

import { rememberHomeWidgetSnapshot } from './home-widget-data';

/**
 * One sink consumes the glanceable snapshot for one native surface (persist,
 * iOS Live Activity/widgets, Android widget/ongoing). Platform sinks register
 * themselves from files their slices own; the layout mount registers only the
 * persist sink.
 */
export type GlanceableSinkContext = {
  /** For token registration only; must never enter the snapshot. */
  organizationId: string | null;
  /** For token registration only; must never enter the snapshot. `null` in
   * the headless background apply when the active-user hint is unavailable. */
  userId: string | null;
};

export type GlanceableSink = {
  /**
   * Re-render from a snapshot the publisher already wrote. A sink that can
   * raise a card may take `ctx` and use it for the token registration of that
   * card; omit it when the caller must never raise a card.
   */
  publish(snapshot: GlanceableAgentsSnapshot, ctx?: GlanceableSinkContext): void;
  /**
   * Optional combined delivery for a context-bearing frame. A sink whose
   * `publish` already reconciles the same native surface `startOrUpdate` would
   * touch implements this so one frame does that work once instead of twice.
   * It must guard each native operation independently and return whether every
   * operation landed; the registry still guards the call and runs later sinks
   * when it reports or throws a failure.
   */
  publishWithContext?(snapshot: GlanceableAgentsSnapshot, ctx: GlanceableSinkContext): boolean;
  /** Owns native terminal dismissal; await submission, never schedule a later JS end. */
  waitForNativeTerminal?(): Promise<void>;
  /**
   * Resolves once the most recent `startOrUpdate` native submission landed. A
   * surface with asynchronous native work implements this so the background
   * push path can hold the headless task open (and reject on failure) instead of
   * finishing before the card is posted. A synchronous surface omits it.
   */
  waitForNativeStart?(): Promise<void>;
  endImmediate(): void;
  startOrUpdate(snapshot: GlanceableAgentsSnapshot, ctx: GlanceableSinkContext): void;
};

const sinks = new Set<GlanceableSink>();

export function registerGlanceableSink(sink: GlanceableSink): void {
  sinks.add(sink);
}

export function unregisterGlanceableSink(sink: GlanceableSink): void {
  sinks.delete(sink);
}

export function getGlanceableSinks(): readonly GlanceableSink[] {
  return [...sinks];
}

function reportSinkFailure(operation: string, error: unknown): void {
  try {
    // Lazy require keeps @sentry/react-native out of the pure test graph, the
    // same reason the Android permission reader defers its import.
    // eslint-disable-next-line typescript-eslint/no-require-imports, typescript-eslint/no-var-requires, unicorn/prefer-module -- lazy native load
    const Sentry = require('@sentry/react-native') as typeof SentryReactNative;
    Sentry.captureException(error, {
      tags: { 'error.subsystem': 'glanceable', 'error.operation': operation },
    });
  } catch {
    // Reporting is best effort; a missing reporter must not mask the guard.
  }
}

/**
 * Run one sink operation and swallow its failure, reporting whether the
 * operation completed. A native surface must never throw into the auth
 * transition, the org switch, or the in-app publisher: a throwing WidgetKit or
 * ActivityKit host function there would abort a sign-in or kill the publisher
 * effect. The background push path deliberately does NOT use this — a native
 * failure must reject so the OS retries the push. Callers that track the frame
 * the native surface last accepted (the publisher's renewal gate) use the
 * result to tell a write that landed from one that did not.
 */
export function guardSink(operation: string, run: () => void): boolean {
  try {
    run();
    return true;
  } catch (error) {
    reportSinkFailure(operation, error);
    return false;
  }
}

/** `guardSink` for every registered sink. One sink's failure never skips the rest. */
export function forEachSink(operation: string, run: (sink: GlanceableSink) => void): void {
  // Snapshot the list: a sink may register or unregister from inside `run`.
  const registered = [...sinks];
  for (const sink of registered) {
    guardSink(operation, () => {
      run(sink);
    });
  }
}

/**
 * Write one frame through each supplied sink, reporting whether every write
 * landed. A context selects the publisher's emit shape (`emit_publish` plus
 * `emit_start_or_update`); without one, only the plain `publish` write runs.
 * Each operation is guarded on its own, so a rejected WidgetKit or ActivityKit
 * call never skips the operation after it or the other sinks. The publisher
 * advances its published deadline only when this returns true and spaces the
 * next renewal by a backoff: a rejected renewal is retried without waiting a
 * full renewal margin and without re-emitting on every heartbeat.
 */
export function writeGlanceableFrame(
  targets: readonly GlanceableSink[],
  snapshot: GlanceableAgentsSnapshot,
  ctx: GlanceableSinkContext | null
): boolean {
  rememberHomeWidgetSnapshot(snapshot);
  let ok = true;
  for (const sink of targets) {
    if (ctx !== null && sink.publishWithContext !== undefined) {
      const outcome: boolean[] = [];
      const delivered = guardSink('emit_publish', () => {
        outcome.push(sink.publishWithContext?.(snapshot, ctx) ?? false);
      });
      ok = delivered && (outcome[0] ?? false) && ok;
    } else {
      const writePublish = () => {
        sink.publish(snapshot);
      };
      ok = guardSink(ctx === null ? 'publish' : 'emit_publish', writePublish) && ok;
      if (ctx !== null) {
        const writeStart = () => {
          sink.startOrUpdate(snapshot, ctx);
        };
        ok = guardSink('emit_start_or_update', writeStart) && ok;
      }
    }
  }
  return ok;
}

/** The LiveActivity token access a surface uses: read its push token and
 *  listen for token updates. */
export type GlanceableActivity = Pick<LiveActivity, 'getPushToken' | 'addPushTokenListener'>;

/**
 * `scope` retires every token of the signed-in scope, followed session cards
 * included. `activity` retires the aggregate card's token. `session` retires
 * only the one session card token the caller passes.
 */
export type ActivityTokenLifetime = 'scope' | 'activity' | 'session';

/** One token read, or a batch of token reads retired in one cleanup pass. */
export type ActivityTokenCleanupInput = Promise<string | null> | readonly Promise<string | null>[];

/** True when the cleanup input is a batch of token reads rather than one read. */
export function isActivityTokenBatch(
  input: ActivityTokenCleanupInput | undefined
): input is readonly Promise<string | null>[] {
  return Array.isArray(input);
}

export type GlanceableDelivery = {
  registerScopeTokens(organizationId: string | null, userId: string | null): void;
  registerTokens(
    snapshot: GlanceableAgentsSnapshot,
    organizationId: string | null,
    userId: string | null,
    activity?: GlanceableActivity
  ): void;
  /** Retire a lifetime and tombstone failures. The optional lookup starts before native end. */
  cleanupTokens(lifetime: ActivityTokenLifetime, activityToken?: ActivityTokenCleanupInput): void;
  /**
   * Reports only the tokens whose unregister failed, so logout can tombstone
   * the failed tokens and retry them later.
   */
  unregisterTokens(
    lifetime?: ActivityTokenLifetime,
    activityToken?: ActivityTokenCleanupInput,
    retiringUserId?: string | null
  ): Promise<{ ok: boolean; tokens: string[] }>;
};

const noopDelivery: GlanceableDelivery = {
  registerScopeTokens() {
    // No-op until a token slice registers a delivery.
  },
  registerTokens() {
    // No-op until a token slice registers a delivery.
  },
  cleanupTokens() {
    // No-op until a token slice registers a delivery.
  },
  async unregisterTokens() {
    // No-op until a token slice registers a delivery.
    await Promise.resolve();
    return { ok: true, tokens: [] };
  },
};

/** Activity-token registrar, set by a later token slice. No-op by default. */
let delivery: GlanceableDelivery = noopDelivery;

export function setGlanceableDelivery(next: GlanceableDelivery): void {
  delivery = next;
}

export function getGlanceableDelivery(): GlanceableDelivery {
  return delivery;
}
