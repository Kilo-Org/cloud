/**
 * Single source of truth for product-signal contracts (Phase 1.1).
 *
 * `services/o11y` produces signal episodes from these schemas and
 * `kwf-webhook /intake/o11y` consumes the same versioned wire payload, so a
 * drift between producer and consumer fails schema validation instead of
 * silently dropping or mis-filing an incident. Keep every object `.strict()`:
 * unknown keys are a contract break, not forward compatibility.
 */
import { z } from 'zod';

export const SURFACES = [
  'web',
  'mobile_ios',
  'mobile_android',
  'cli',
  'vscode_extension',
  'jetbrains',
  'gateway',
  'api',
  'bot',
  'worker',
] as const;
export const SurfaceSchema = z.enum(SURFACES);
export type Surface = z.infer<typeof SurfaceSchema>;

/**
 * Signal classes A–F. The letter is the stable wire value; the description is
 * documentation only and must never be parsed.
 * A zero-success bypass, B new refusal reason, C per-actor repetition loop,
 * D release-delta surge, E read-only invariant violation, F SLO burn (the
 * pre-existing o11y burn-rate episodes, folded into the same vocabulary).
 */
export const SIGNAL_CLASSES = ['A', 'B', 'C', 'D', 'E', 'F'] as const;
export const SignalClassSchema = z.enum(SIGNAL_CLASSES);
export type SignalClass = z.infer<typeof SignalClassSchema>;

export const SIGNAL_CLASS_DESCRIPTIONS: Record<SignalClass, string> = {
  A: 'zero-success bypass',
  B: 'new refusal reason',
  C: 'per-actor repetition loop',
  D: 'release-delta surge',
  E: 'invariant violation',
  F: 'slo burn',
};

export const DETECTOR_IDS = [
  'zero_success',
  'new_refusal_reason',
  'repetition_loop',
  'release_delta',
  'invariant',
  'slo_burn',
] as const;
export const DetectorIdSchema = z.enum(DETECTOR_IDS);
export type DetectorId = z.infer<typeof DetectorIdSchema>;

export const DETECTOR_SIGNAL_CLASS: Record<DetectorId, SignalClass> = {
  zero_success: 'A',
  new_refusal_reason: 'B',
  repetition_loop: 'C',
  release_delta: 'D',
  invariant: 'E',
  slo_burn: 'F',
};

export const SignalSeveritySchema = z.enum(['page', 'ticket', 'info']);
export type SignalSeverity = z.infer<typeof SignalSeveritySchema>;

export const MAX_MUTE_MS = 30 * 24 * 60 * 60 * 1000;

/** Wire cap for signal `mechanism` values. */
export const MAX_MECHANISM_CHARS = 200;
/** Wire cap for evidence routes and each sampled route. */
export const MAX_EVIDENCE_ROUTE_CHARS = 512;
/** Wire cap for evidence deployment identifiers. */
export const MAX_DEPLOYMENT_ID_CHARS = 128;
/** Wire cap for sampled routes on signal evidence. */
export const MAX_SAMPLE_ROUTES = 5;
/** Maximum retained cycle timestamps recorded on an episode. */
export const MAX_CYCLE_TIMESTAMPS = 64;
/** Consecutive below observations required before an active episode resolves. */
export const CONSECUTIVE_BELOW_TO_RESOLVE = 3;

const cycleTimestampsMs = z.array(z.number().int().nonnegative()).max(MAX_CYCLE_TIMESTAMPS);
const openedAtMs = z.number().int().nonnegative();

/**
 * Episode lifecycle as a tagged union. `cycleTimestampsMs` records the open
 * times inside the trailing flap window so the episode machine can promote a
 * flapping episode to `chronic` without extra storage. `muted` carries both
 * endpoints so the 30-day cap is enforceable by the schema alone.
 */
export const EpisodeStateSchema = z
  .discriminatedUnion('state', [
    z
      .object({
        state: z.literal('closed'),
        consecutiveBelowCount: z.literal(0),
        cycleTimestampsMs,
      })
      .strict(),
    z
      .object({
        state: z.literal('open'),
        openedAtMs,
        consecutiveBelowCount: z.literal(0),
        cycleTimestampsMs,
      })
      .strict(),
    z
      .object({
        state: z.literal('worsening'),
        openedAtMs,
        consecutiveBelowCount: z.literal(0),
        cycleTimestampsMs,
      })
      .strict(),
    z
      .object({
        state: z.literal('resolving'),
        openedAtMs,
        consecutiveBelowCount: z
          .number()
          .int()
          .min(1)
          .max(CONSECUTIVE_BELOW_TO_RESOLVE - 1),
        cycleTimestampsMs,
      })
      .strict(),
    z
      .object({
        state: z.literal('chronic'),
        openedAtMs,
        consecutiveBelowCount: z
          .number()
          .int()
          .min(0)
          .max(CONSECUTIVE_BELOW_TO_RESOLVE - 1),
        cycleTimestampsMs,
      })
      .strict(),
    z
      .object({
        state: z.literal('muted'),
        mutedAtMs: z.number().int().nonnegative(),
        untilMs: z.number().int().nonnegative(),
        reason: z.string().min(1).max(200),
        openedAtMs: openedAtMs.optional(),
        // The active episode a mute suspends, preserved so expiry resumes its
        // hysteresis (kind + consecutive-below progress) instead of restarting
        // from closed. Absent when a closed episode was muted; states stored
        // before these fields existed carry only `openedAtMs` and resume as
        // `open` with a zero count.
        activeState: z.enum(['open', 'worsening', 'resolving', 'chronic']).optional(),
        consecutiveBelowCount: z
          .number()
          .int()
          .min(0)
          .max(CONSECUTIVE_BELOW_TO_RESOLVE - 1)
          .optional(),
        cycleTimestampsMs,
      })
      .strict(),
  ])
  .superRefine((episode, ctx) => {
    if (episode.state !== 'muted') return;
    if (episode.untilMs <= episode.mutedAtMs) {
      ctx.addIssue({
        code: 'custom',
        path: ['untilMs'],
        message: 'muted.untilMs must be after muted.mutedAtMs',
      });
    }
    if (episode.untilMs - episode.mutedAtMs > MAX_MUTE_MS) {
      ctx.addIssue({
        code: 'custom',
        path: ['untilMs'],
        message: 'a mute must not exceed 30 days',
      });
    }
    if (episode.activeState !== undefined && episode.openedAtMs === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['activeState'],
        message: 'muted.activeState requires muted.openedAtMs',
      });
    }
    if (episode.consecutiveBelowCount !== undefined && episode.activeState === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['consecutiveBelowCount'],
        message: 'muted.consecutiveBelowCount requires muted.activeState',
      });
    }
  });
export type EpisodeState = z.infer<typeof EpisodeStateSchema>;
export type EpisodeStateKind = EpisodeState['state'];

export const SIGNAL_FINGERPRINT_PATTERN = /^sig_v1_[0-9a-f]{16}$/;
export const SignalFingerprintSchema = z.string().regex(SIGNAL_FINGERPRINT_PATTERN);

function normalizeFingerprintPart(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, ' ');
}

/**
 * Deterministic identity of a signal: surface + mechanism + failure only.
 * Version, deployment, and time are deliberately excluded so a regression of
 * the same underlying failure rejoins the existing episode instead of
 * spawning a new incident per release. FNV-1a 64-bit over the canonical
 * joined string; synchronous and dependency-free so every runtime (Worker,
 * web, mobile, webhook consumer) derives identical bytes.
 */
export function computeSignalFingerprint(input: {
  surface: Surface;
  mechanism: string;
  failure: string;
}): string {
  const canonical = [
    normalizeFingerprintPart(input.surface),
    normalizeFingerprintPart(input.mechanism),
    normalizeFingerprintPart(input.failure),
  ].join('\u001f');
  let hash = BigInt('0xcbf29ce484222325');
  const prime = BigInt('0x100000001b3');
  const mask = BigInt('0xffffffffffffffff');
  for (let i = 0; i < canonical.length; i++) {
    hash ^= BigInt(canonical.charCodeAt(i));
    hash = (hash * prime) & mask;
  }
  return `sig_v1_${hash.toString(16).padStart(16, '0')}`;
}

export const SignalEvidenceSchema = z
  .object({
    distinctActors: z.number().int().nonnegative(),
    okCount: z.number().int().nonnegative(),
    failCount: z.number().int().nonnegative(),
    windowMinutes: z.number().positive(),
    route: z.string().min(1).max(MAX_EVIDENCE_ROUTE_CHARS).optional(),
    deploymentId: z.string().min(1).max(MAX_DEPLOYMENT_ID_CHARS).optional(),
    sampleRoutes: z
      .array(z.string().min(1).max(MAX_EVIDENCE_ROUTE_CHARS))
      .max(MAX_SAMPLE_ROUTES)
      .optional(),
  })
  .strict();
export type SignalEvidence = z.infer<typeof SignalEvidenceSchema>;

/**
 * Versioned v1 wire contract between `services/o11y` and
 * `kwf-webhook /intake/o11y`. Bump `version` and add a new schema for any
 * breaking change; never widen v1 in place.
 */
export const SignalEpisodeWebhookPayloadSchema = z
  .object({
    version: z.literal('v1'),
    kind: z.literal('o11y.signal.episode'),
    fingerprint: SignalFingerprintSchema,
    surface: SurfaceSchema,
    signalClass: SignalClassSchema,
    detectorId: DetectorIdSchema,
    severity: SignalSeveritySchema,
    mechanism: z.string().min(1).max(MAX_MECHANISM_CHARS),
    failure: z.string().min(1).max(200),
    flowId: z.string().min(1).max(64).optional(),
    episode: EpisodeStateSchema,
    evidence: SignalEvidenceSchema,
    observedAtMs: z.number().int().nonnegative(),
    dispatchMode: z.enum(['shadow', 'webhook']),
  })
  .strict()
  .superRefine((payload, ctx) => {
    if (DETECTOR_SIGNAL_CLASS[payload.detectorId] !== payload.signalClass) {
      ctx.addIssue({
        code: 'custom',
        path: ['signalClass'],
        message: 'signalClass must match detectorId',
      });
    }
    const expected = computeSignalFingerprint({
      surface: payload.surface,
      mechanism: payload.mechanism,
      failure: payload.failure,
    });
    if (expected !== payload.fingerprint) {
      ctx.addIssue({
        code: 'custom',
        path: ['fingerprint'],
        message: 'fingerprint must equal computeSignalFingerprint(surface, mechanism, failure)',
      });
    }
  });
export type SignalEpisodeWebhookPayload = z.infer<typeof SignalEpisodeWebhookPayloadSchema>;
