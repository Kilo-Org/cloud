import type { AutoModelPreviewProfile } from '@kilocode/auto-routing-contracts';

/** Privacy-safe model bucket for Auto Model preview telemetry (never carries prompt text or custom model IDs). */
export type AutoModelPreviewModelKind =
  | 'auto_efficient'
  | 'auto_frontier'
  | 'auto_other'
  | 'explicit'
  | 'unknown';

export type AutoModelPreviewClickAction = 'open' | 'close' | 'refresh' | 'retry';

export type AutoModelPreviewDataSource = 'cache' | 'inflight' | 'network' | 'none';

export type AutoModelPreviewSurface = 'cloud_new_session' | 'cloud_chat';

export const AutoModelPreviewTelemetryEvent = {
  PREVIEW_CLICKED: 'Auto Model Preview Clicked',
  PREVIEW_RESOLVED: 'Auto Model Preview Resolved',
  PREVIEW_PROMPT_SUBMITTED: 'Auto Model Preview Prompt Submitted',
} as const;

export type AutoModelPreviewTelemetryPayload =
  | {
      readonly kind: 'clicked';
      readonly action: AutoModelPreviewClickAction;
      readonly source: AutoModelPreviewDataSource;
      readonly modelKind: AutoModelPreviewModelKind;
      readonly promptLength: number;
      readonly clicksForDraft: number;
      readonly clicksTotal: number;
      readonly stale: boolean;
      readonly surface: AutoModelPreviewSurface;
      readonly agent?: string;
    }
  | {
      readonly kind: 'resolved';
      readonly outcome: 'success' | 'error';
      readonly durationMs: number;
      readonly modelKind: AutoModelPreviewModelKind;
      readonly surface: AutoModelPreviewSurface;
      readonly profile?: AutoModelPreviewProfile;
      readonly illustrative?: boolean;
    }
  | {
      readonly kind: 'prompt_submitted';
      readonly previewClicks: number;
      readonly previewed: boolean;
      readonly modelKind: AutoModelPreviewModelKind;
      readonly surface: AutoModelPreviewSurface;
    };

export type AutoModelPreviewCapture = (event: string, properties: Record<string, unknown>) => void;

export function formatAutoModelPreviewTelemetry(payload: AutoModelPreviewTelemetryPayload): {
  readonly event: string;
  readonly properties: Record<string, unknown>;
} {
  if (payload.kind === 'clicked') {
    const { kind: _, ...properties } = payload;
    return { event: AutoModelPreviewTelemetryEvent.PREVIEW_CLICKED, properties };
  }
  if (payload.kind === 'resolved') {
    const { kind: _, ...properties } = payload;
    return { event: AutoModelPreviewTelemetryEvent.PREVIEW_RESOLVED, properties };
  }
  const { kind: _, ...properties } = payload;
  return { event: AutoModelPreviewTelemetryEvent.PREVIEW_PROMPT_SUBMITTED, properties };
}

export function captureAutoModelPreviewTelemetry(
  capture: AutoModelPreviewCapture | undefined,
  payload: AutoModelPreviewTelemetryPayload
): void {
  if (!capture) return;
  const formatted = formatAutoModelPreviewTelemetry(payload);
  capture(formatted.event, formatted.properties);
}
