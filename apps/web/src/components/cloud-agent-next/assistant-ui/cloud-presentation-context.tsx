'use client';
import React from 'react';

import { createContext, useContext, type ReactNode } from 'react';
import type { MessagePartState } from '@assistant-ui/react';
import type { ReadOnlyQuestionState } from '../QuestionToolStatus';
import type { OpenChildSession } from '../ChildSessionSection';
import type { StoredMessage } from '../types';
import type { CloudMessagePresentation, CloudPartPresentation } from './presentation-types';

export type CloudPresentationActions = {
  collapseTools?: boolean;
  getChildMessages?: (sessionId: string) => StoredMessage[];
  onOpenChildSession?: OpenChildSession;
  onOpenPreparationDetails?: (attemptId: string) => void;
  depth: number;
  presentationMode: 'live' | 'historical';
  questionState?: ReadOnlyQuestionState;
  renderChildTranscript: (
    messages: StoredMessage[],
    depth: number,
    getChildMessages?: (sessionId: string) => StoredMessage[]
  ) => ReactNode;
};

export const CloudPresentationContext = createContext<CloudPresentationActions | null>(null);

export function useCloudPresentationActions() {
  const actions = useContext(CloudPresentationContext);
  if (!actions) throw new Error('Cloud transcript requires presentation actions');
  return actions;
}

export const CloudMessagePresentationContext = createContext<CloudMessagePresentation | null>(null);

export function useCloudMessagePresentation(): CloudMessagePresentation {
  const presentation = useContext(CloudMessagePresentationContext);
  if (!presentation) throw new Error('Cloud message requires projected SDK metadata');
  return presentation;
}

type CloudPartPresentationIndex = {
  byId: Map<string, CloudPartPresentation>;
  byToolCallId: Map<string, CloudPartPresentation>;
};

const presentationIndexCache = new WeakMap<
  readonly CloudPartPresentation[],
  CloudPartPresentationIndex
>();

function getPresentationIndex(parts: readonly CloudPartPresentation[]): CloudPartPresentationIndex {
  const cached = presentationIndexCache.get(parts);
  if (cached) return cached;

  const byId = new Map<string, CloudPartPresentation>();
  const byToolCallId = new Map<string, CloudPartPresentation>();
  for (const candidate of parts) {
    if (!byId.has(candidate.id)) byId.set(candidate.id, candidate);
    if (candidate.toolCallId !== undefined && !byToolCallId.has(candidate.toolCallId)) {
      byToolCallId.set(candidate.toolCallId, candidate);
    }
  }

  const index = { byId, byToolCallId };
  presentationIndexCache.set(parts, index);
  return index;
}

export function findCloudPartPresentation(
  presentation: CloudMessagePresentation,
  part: MessagePartState
): CloudPartPresentation | undefined {
  if (part.type === 'tool-call') {
    if (typeof part.toolCallId !== 'string') return undefined;
    return getPresentationIndex(presentation.parts).byToolCallId.get(part.toolCallId);
  }
  if (!('id' in part) || typeof part.id !== 'string') return undefined;
  return getPresentationIndex(presentation.parts).byId.get(part.id);
}
