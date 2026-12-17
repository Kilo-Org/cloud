import {
  isVirtualAutoModelId,
  type AutoModelPreviewInput,
  type AutoModelPreviewProfile,
} from '@kilocode/auto-routing-contracts';
import type { AutoModelPreviewModelKind } from './telemetry';

export interface PreviewModelOption {
  readonly id: string;
  readonly name?: string;
}

/** Strips the optional `kilo/` gateway prefix used by Cloud Agent runtime model IDs. */
export function normalizePreviewModelId(modelId: string | undefined): string {
  if (!modelId) return '';
  const trimmed = modelId.trim();
  return trimmed.startsWith('kilo/') ? trimmed.slice('kilo/'.length) : trimmed;
}

export function normalizePreviewVariant(variant: string | null | undefined): string | null {
  if (!variant) return null;
  const trimmed = variant.trim();
  return trimmed ? trimmed : null;
}

export function isAutoModelId(modelId: string | undefined): boolean {
  const normalized = normalizePreviewModelId(modelId);
  if (!normalized) return false;
  return isVirtualAutoModelId(normalized) || normalized.toLowerCase().startsWith('auto-');
}

export function profileForAutoModel(
  modelId: string | undefined
): AutoModelPreviewProfile | undefined {
  const normalized = normalizePreviewModelId(modelId);
  if (!normalized || !isAutoModelId(normalized)) return undefined;
  return normalized.toLowerCase().includes('frontier') ? 'frontier' : 'efficient';
}

export function modelKindOf(modelId: string | undefined): AutoModelPreviewModelKind {
  const normalized = normalizePreviewModelId(modelId);
  if (!normalized) return 'unknown';
  if (!isAutoModelId(normalized)) return 'explicit';
  const lower = normalized.toLowerCase();
  if (lower.includes('frontier')) return 'auto_frontier';
  if (lower.includes('efficient')) return 'auto_efficient';
  return 'auto_other';
}

export function canPreviewAutoModel(input: {
  readonly text: string;
  readonly disabled: boolean;
}): boolean {
  if (input.disabled) return false;
  return input.text.trim().length > 0;
}

export function formatEstimatedCost(
  costUsd: number | null,
  notAvailable = 'Not available.'
): string {
  if (costUsd === null || !Number.isFinite(costUsd)) return notAvailable;
  if (costUsd <= 0) return '$0.00';
  if (costUsd < 0.01) return '<$0.01';
  return `~$${costUsd.toFixed(2)}`;
}

function resolveModelName(
  modelId: string,
  models: readonly PreviewModelOption[] | undefined
): string | undefined {
  if (!models?.length) return undefined;
  const normalized = normalizePreviewModelId(modelId);
  const found = models.find(
    item => item.id === modelId || normalizePreviewModelId(item.id) === normalized
  );
  return found?.name?.trim() || undefined;
}

export function buildAutoModelPreviewInput(input: {
  readonly prompt: string;
  readonly model: string | undefined;
  readonly variant?: string | null;
  readonly models?: readonly PreviewModelOption[];
  readonly agent?: string;
}): AutoModelPreviewInput {
  const normalizedId = normalizePreviewModelId(input.model);
  const profile = profileForAutoModel(normalizedId);
  const explicitId = normalizedId && !isAutoModelId(normalizedId) ? normalizedId : undefined;
  const explicitName = explicitId
    ? resolveModelName(input.model ?? explicitId, input.models)
    : undefined;
  const explicitVariant = explicitId ? normalizePreviewVariant(input.variant) : null;
  const trimmedAgent = input.agent?.trim();

  return {
    prompt: input.prompt.trim(),
    ...(trimmedAgent ? { agent: trimmedAgent } : {}),
    ...(profile ? { profile } : {}),
    ...(explicitId
      ? {
          currentModel: {
            providerID: 'kilo',
            id: explicitId,
            ...(explicitName ? { name: explicitName } : {}),
            ...(explicitVariant ? { variant: explicitVariant } : {}),
          },
        }
      : {}),
  };
}
