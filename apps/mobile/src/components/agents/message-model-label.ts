import { getStepFinishRoutedModel } from '@kilocode/cloud-agent-sdk/part-utils';

import { type StoredMessage } from '@kilocode/cloud-agent-sdk';
import { z } from 'zod';

/**
 * Resolve the concrete (providerID, modelID) for one assistant message.
 *
 * Prefers the routed model on the LAST step-finish part that carries one
 * (kilo-auto and mid-session switches), then falls back to info-level
 * provider/model. Used by message details (long-press sheet); the transcript
 * no longer renders a per-message model label.
 */

export type ResolvedModel = { providerID: string; modelID: string };

const nonEmptyModelFieldSchema = z.string().min(1);

/** Resolve the info-level assistant model, tolerating legacy blank fields. */
export function resolveMessageInfoModel(message: StoredMessage): ResolvedModel | null {
  if (message.info.role !== 'assistant') {
    return null;
  }
  // Stored messages can predate `providerID`/`modelID` being required fields;
  // missing, blank, or non-string malformed values are rejected here.
  const providerID = nonEmptyModelFieldSchema.safeParse(message.info.providerID);
  const modelID = nonEmptyModelFieldSchema.safeParse(message.info.modelID);
  if (providerID.success && modelID.success) {
    return { providerID: providerID.data, modelID: modelID.data };
  }
  return null;
}

/**
 * Pick the (providerID, modelID) that should be displayed for an assistant
 * message, preferring the routed model stamped on the last step-finish
 * part that carries one. Returns `null` for non-assistant messages or when
 * no resolvable model info is present.
 */
export function resolveMessageDisplayModel(message: StoredMessage): ResolvedModel | null {
  if (message.info.role !== 'assistant') {
    return null;
  }

  // Iterate `message.parts`, find step-finish parts, take the LAST one for
  // which `getStepFinishRoutedModel` returns a value, and use that ref.
  // (An assistant message can have several step-finish parts when the CLI
  // ran a sub-step or a tool loop; only the most recent routing wins.)
  let lastRouted: ResolvedModel | null = null;
  for (const part of message.parts) {
    if (part.type === 'step-finish') {
      const routed = getStepFinishRoutedModel(part);
      if (routed) {
        lastRouted = routed;
      }
    }
  }
  if (lastRouted) {
    return lastRouted;
  }

  // Fall back to the info-level model the message was created with.
  return resolveMessageInfoModel(message);
}
