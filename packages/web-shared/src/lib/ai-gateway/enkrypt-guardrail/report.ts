import * as z from 'zod';
import {
  ENKRYPT_DETECTOR_IDS,
  EnkryptPiiGroupSchema,
  type EnkryptDetectorId,
} from '@kilocode/db/schema-types';
import type { EnkryptDetectRequestDetectors } from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/detectors';
import type { EnkryptGuardrailConfig } from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/settings';

/**
 * The default bound of a scan, which admins can change in the gateway configuration. The input
 * guardrail starts one deadline for all Enkrypt calls of a request, which run with bounded
 * concurrency: those of its blocking detectors first, then those of its log-only detectors.
 * The gateway awaits the blocking scans just before the upstream request, so this is the most
 * latency an enabled organization's request can gain. The log-only scans, which the request does
 * not wait for, get what the blocking scans leave of it. Defined here so the request log UI can
 * show it.
 */
export const ENKRYPT_GUARDRAIL_TIMEOUT_MS = 60_000;

/**
 * PLACEHOLDER: Enkrypt documents Guardrails credits only as a monthly plan allowance, with no price
 * per credit, so Kilo's rate is not known yet. Replace this before the guardrail is enabled for any
 * organization that is not an internal test organization.
 */
export const MICRODOLLARS_PER_ENKRYPT_CREDIT = 100;

export function enkryptCreditsToMicrodollars(creditsCost: number | null): number {
  if (creditsCost === null || !Number.isFinite(creditsCost) || creditsCost <= 0) return 0;
  return Math.round(creditsCost * MICRODOLLARS_PER_ENKRYPT_CREDIT);
}

const DetectorIdSchema = z.enum(ENKRYPT_DETECTOR_IDS);

/**
 * One detector of the organization's configuration. Keywords, topics, and policy text are
 * organization-authored and can name confidential subjects, so only their sizes are reported.
 */
const DetectorSettingsSchema = z.object({
  detector: DetectorIdSchema,
  action: z.enum(['block', 'log']),
  pii_groups: z.array(EnkryptPiiGroupSchema).optional(),
  banned_keyword_count: z.number().optional(),
  topic_count: z.number().optional(),
  policy_format: z.enum(['rules', 'text']).optional(),
  policy_rule_count: z.number().optional(),
});

type DetectorSettings = z.infer<typeof DetectorSettingsSchema>;

const GuardrailSettingsSchema = z.object({
  status: z.enum(['ready', 'invalid']),
  detectors: z.array(DetectorSettingsSchema),
});

const ScanDecisionSchema = z.enum([
  'allowed',
  'blocked',
  'error_fail_closed',
  /** Enkrypt failed, so the blocking scan let the content through unscanned. */
  'error_fail_open',
  'error_logged',
  'client_aborted',
]);

const VerdictSchema = z.enum(['skip', 'allow', 'fail_open', 'block', 'unavailable']);

const VerdictCacheSchema = z.enum(['off', 'miss', 'hit', 'error']);

/**
 * A `log_only` scan has no detector that can block, so the request does not wait for it and its
 * failures are only logged: the request is never rejected because of it.
 */
export const EnkryptScanKindSchema = z.enum(['blocking', 'log_only']);

export type EnkryptScanKind = z.infer<typeof EnkryptScanKindSchema>;

/**
 * What a scan covers: one of the request's tool definitions or response formats, its system
 * prompt, its conversation, or the model's response.
 */
export const EnkryptScanPartSchema = z.enum(['tools', 'system', 'conversation', 'response']);

export type EnkryptScanPart = z.infer<typeof EnkryptScanPartSchema>;

const SegmentsPartSchema = EnkryptScanPartSchema.extract(['system', 'conversation']);

/** A part scanned segment by segment: the system prompt or the conversation. */
export type EnkryptSegmentsPart = z.infer<typeof SegmentsPartSchema>;

const UnavailableReasonSchema = z.enum(['transient', 'timeout', 'failed']);

export type EnkryptUnavailableReason = z.infer<typeof UnavailableReasonSchema>;

/** Fields shared by a single scan and the aggregate of a request's tool definition scans. */
const scanOutcomeShape = {
  scan: EnkryptScanKindSchema,
  detectors_enabled: z.array(DetectorIdSchema),
  detectors_blocking: z.array(DetectorIdSchema),
  verdict_cache: VerdictCacheSchema,
  total_characters: z.number(),
  /**
   * Characters the verdict cache covered: whole segments, and the body text of cached slices of a
   * segment split for being too long for one call. Reports written before slices were counted
   * cover whole segments only.
   */
  cached_characters: z.number(),
  /**
   * Units whose verdicts are cached on their own: a segment, or a slice of a segment too long for
   * one call. Absent from reports written before units were counted.
   */
  total_units: z.number().optional(),
  /** Units with a cached verdict, so not scanned. Absent where `total_units` is. */
  cached_units: z.number().optional(),
  /**
   * Calls of an input part that failed but whose units are cached as allowed for the short
   * failed-scan TTL anyway, so they are not scanned again until it expires. Counts eligibility:
   * whether each write landed is in `verdict_cache_write`. Absent from reports written before it
   * was counted, and from per-call and output scan reports.
   */
  failed_calls_cached: z.number().optional(),
  /**
   * Calls of an input part whose verdicts are cached for the usual TTL: a clean allow, a log-only
   * detection, or a genuine block. Counts eligibility like `failed_calls_cached`, which counts the
   * failed ones. Absent from reports written before it was counted, and from per-call and output
   * scan reports.
   */
  calls_cached: z.number().optional(),
  /**
   * How each call of an input part ended, apart from those counted in `calls_skipped`. `failed`
   * calls were sent but returned no usable result, such as one cut off by the deadline; `not_sent`
   * calls were never sent, because the request's deadline left no time, the client disconnected,
   * or the guardrail could not run. Absent from reports written before it was counted, and from
   * per-call and output scan reports.
   */
  call_outcomes: z
    .object({
      allowed: z.number(),
      flagged: z.number(),
      blocked: z.number(),
      failed: z.number(),
      not_sent: z.number(),
    })
    .optional(),
  /**
   * Calls of an input part not made because an earlier call of the request's blocking scan, or a
   * cached block, possibly of this part, blocked the request. Their units are neither scanned nor
   * cached. A part decided by its own cached block reports `blocked`; a part all of whose calls
   * were skipped because another part blocked the request reports `allowed`, with no attempt.
   * Absent from reports written before scans stopped at a block, and from per-call and output scan
   * reports.
   */
  calls_skipped: z.number().optional(),
  /**
   * Includes the headers of split segments and the text their slices overlap by, so it can exceed
   * `total_characters`.
   */
  scanned_characters: z.number(),
  decision: ScanDecisionSchema,
  error: z.string().nullable(),
  detectors_fired: z.array(DetectorIdSchema),
  /**
   * Enkrypt calls made. A call the request's deadline left no time to start is not made, and fails
   * with a `timeout` error.
   */
  attempts: z.number(),
  credits_cost: z.number().nullable(),
  /**
   * For an input part, the sum of its calls' latencies: the total time spent in Enkrypt calls,
   * which with bounded concurrency can exceed the elapsed time of the scan. Older reports may also
   * include time spent waiting for a free call slot.
   */
  latency_ms: z.number(),
};

/**
 * One Enkrypt scan: of the blocking detectors or the log-only detectors, over one of the request's
 * tool definitions, its system prompt, its conversation, or the model's response, or one chunk of
 * them.
 */
const EnkryptScanReportSchema = z.object({
  ...scanOutcomeShape,
  part: EnkryptScanPartSchema,
  total_segments: z.number(),
  cached_segments: z.number(),
  /** Attachments, such as images, sent to Enkrypt only as an omission marker. */
  omitted_attachments: z.number(),
});

export type EnkryptScanReport = z.infer<typeof EnkryptScanReportSchema>;

/** At most this many flagged tools are listed; `tools_flagged` counts them all. */
export const MAX_REPORTED_FLAGGED_TOOLS = 20;

/** A tool definition or response format whose scan fired a detector or failed. */
const FlaggedToolSchema = z.object({
  kind: z.enum(['tool', 'response_format']),
  name: z.string().nullable(),
  detectors_fired: z.array(DetectorIdSchema),
  error: z.string().nullable(),
});

export type EnkryptFlaggedTool = z.infer<typeof FlaggedToolSchema>;

/**
 * The scans of a request's tool definitions and response formats by the blocking or the log-only
 * detectors, aggregated: each segment of each is cached on its own, and each tool with uncached
 * segments is scanned by its own calls. `verdict_cache` is `hit` when the cache covered at least
 * one segment. The decision and error are those of the most severe tool. Characters, calls,
 * credits, and latencies are summed.
 */
const EnkryptToolScanReportSchema = z.object({
  ...scanOutcomeShape,
  part: z.literal('tools'),
  tools_total: z.number(),
  /**
   * Decided by the cache, with the same organization and detectors: every segment allowed before,
   * or any segment blocked before. Not scanned again.
   */
  tools_cached: z.number(),
  /**
   * With segments the cache did not cover, which were scanned by the tool's own calls, or failed. A
   * tool all of whose calls were skipped, counted in `calls_skipped`, is neither cached nor scanned.
   */
  tools_scanned: z.number(),
  tools_flagged: z.number(),
  /** The tools that fired a detector or failed, most severe first, by name only. */
  flagged_tools: z.array(FlaggedToolSchema),
});

export type EnkryptToolScanReport = z.infer<typeof EnkryptToolScanReportSchema>;

const VerdictCacheWriteSchema = z.enum(['written', 'failed', 'skipped']);

/**
 * The verdict cache writes of a scan, one per cached segment or slice: `failed` if any write failed,
 * else `written` if any was written, else `skipped`.
 */
const verdictCacheWriteShape = { verdict_cache_write: VerdictCacheWriteSchema };

/**
 * The scan of a request's system prompt or conversation by the blocking or the log-only detectors.
 * Each segment has its verdict cached on its own; `cached_segments` counts those the cache covered
 * whole. Each uncached one, or each slice of one, is a chunk scanned by its own Enkrypt call. The
 * decision is that of the most severe chunk, and the error that of the most severe chunk that failed.
 * Characters, calls, credits, and latencies are summed.
 */
const EnkryptSegmentsScanReportSchema = EnkryptScanReportSchema.extend({
  part: SegmentsPartSchema,
  /**
   * Calls the uncached units needed, one each, so 0 when the cache covered all of them. Reports
   * written before each unit had its own call count packed calls.
   */
  chunks: z.number(),
});

/** A scan of the input guardrail: the aggregate of the tool definitions, the system prompt, or the conversation. */
const EnkryptInputScanReportSchema = z.union([
  EnkryptToolScanReportSchema.extend(verdictCacheWriteShape),
  EnkryptSegmentsScanReportSchema.extend(verdictCacheWriteShape),
]);

export type EnkryptInputScanReport = z.infer<typeof EnkryptInputScanReportSchema>;

type EnkryptSegmentsScanReport = z.infer<typeof EnkryptSegmentsScanReportSchema>;

/** An input guardrail scan before its verdict cache write is known. */
export type EnkryptInputPartScanReport = EnkryptToolScanReport | EnkryptSegmentsScanReport;

/**
 * What the input guardrail did for one request. Holds settings, counts, outcomes, and the names of
 * flagged tools only, never other request text, Enkrypt's messages, or verdict cache keys.
 */
export const EnkryptGuardrailReportSchema = z.object({
  /** Null when the scan could not be prepared, which rejects the request. */
  settings: GuardrailSettingsSchema.nullable(),
  /**
   * The verdict the request acted on; `skip` when no blocking detector gated it, and `fail_open`
   * when Enkrypt failed, so the request was sent without a complete scan.
   */
  verdict: VerdictSchema,
  unavailable_reason: UnavailableReasonSchema.nullable(),
  /**
   * How long the request waited for the verdict, or null when it never waited. Detectors that only
   * log add no wait, so for them it is the log-only scan time: from when the request awaited the
   * verdict until the log-only scan finished. Reports written before that hold the actual wait,
   * about 0 ms.
   */
  added_latency_ms: z.number().nullable(),
  /**
   * The deadline the request's calls shared, from the gateway configuration's Enkrypt limits. Absent
   * from reports written before it was configurable, when it was always `ENKRYPT_GUARDRAIL_TIMEOUT_MS`.
   */
  deadline_ms: z.number().optional(),
  scans: z.array(EnkryptInputScanReportSchema),
});

export type EnkryptGuardrailReport = z.infer<typeof EnkryptGuardrailReportSchema>;

/** A scan of the output guardrail, which scans the whole response. */
const EnkryptOutputScanReportSchema = EnkryptScanReportSchema.extend({
  part: z.literal('response'),
});

export type EnkryptOutputScanReport = z.infer<typeof EnkryptOutputScanReportSchema>;

/**
 * What the output guardrail did for one response. Holds settings, sizes, timings, and outcomes
 * only, never response text or Enkrypt's messages. Output scans never use the verdict cache.
 *
 * Output guardrail support was removed, so gateways no longer write this report; it stays so
 * request logs archived before then still parse, and support may be re-added in the future.
 */
export const EnkryptOutputGuardrailReportSchema = z.object({
  settings: GuardrailSettingsSchema,
  /** Whether a blocking detector held the response back until it was scanned. */
  held_back: z.boolean(),
  /** Upstream response bytes read before the decision, or null when not held back. */
  held_bytes: z.number().nullable(),
  /** From the guardrail's first read until the upstream response ended, so mostly generation. */
  held_ms: z.number().nullable(),
  upstream_read_failed: z.boolean(),
  /** Length of the scanned response text, or null when the response was not read. */
  output_characters: z.number().nullable(),
  /** Why Enkrypt was not asked. A blocking guardrail then withholds the response. */
  not_scanned_reason: z
    .enum(['invalid_config', 'output_too_large', 'held_output_too_large'])
    .nullable(),
  /**
   * The verdict the response acted on; `skip` when no blocking detector gated it, and `fail_open`
   * when Enkrypt failed, so the response was released unscanned.
   */
  verdict: VerdictSchema,
  unavailable_reason: UnavailableReasonSchema.nullable(),
  /**
   * How long the held-back response waited for the verdict after the upstream response ended.
   * Detectors that only log hold nothing back, so for them it is the log-only scan time: from the
   * end of the upstream response until the log-only scan finished. Null in reports written before
   * that.
   */
  added_latency_ms: z.number().nullable(),
  scans: z.array(EnkryptOutputScanReportSchema),
});

export type EnkryptOutputGuardrailReport = z.infer<typeof EnkryptOutputGuardrailReportSchema>;

function detectorSettings(
  detectors: EnkryptDetectRequestDetectors,
  blocking: readonly EnkryptDetectorId[]
): DetectorSettings[] {
  return ENKRYPT_DETECTOR_IDS.flatMap((detector): DetectorSettings[] => {
    if (!detectors[detector]) return [];
    const base = { detector, action: blocking.includes(detector) ? 'block' : 'log' } as const;
    const { pii, keyword_detector, topic_detector, policy_violation } = detectors;
    switch (detector) {
      case 'pii':
        return [{ ...base, pii_groups: pii?.groups }];
      case 'keyword_detector':
        return [{ ...base, banned_keyword_count: keyword_detector?.banned_keywords.length ?? 0 }];
      case 'topic_detector':
        return [{ ...base, topic_count: topic_detector?.topic.length ?? 0 }];
      case 'policy_violation':
        return [
          policy_violation && 'rules' in policy_violation
            ? { ...base, policy_format: 'rules', policy_rule_count: policy_violation.rules.length }
            : { ...base, policy_format: 'text' },
        ];
      default:
        return [base];
    }
  });
}

export function guardrailSettings(
  config: EnkryptGuardrailConfig
): z.infer<typeof GuardrailSettingsSchema> {
  return {
    status: config.status,
    detectors:
      config.status === 'ready' ? detectorSettings(config.detectors, config.blockingDetectors) : [],
  };
}
