/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture data does not ship. */
import { type ToolPart } from '@kilocode/cloud-agent-sdk';
import { View } from 'react-native';

import { PartDetailSheetView, ToolPartDetailNotice } from './part-detail-sheet';
import { type ToolDetailState } from './tool-part-detail-state';

export type PartDetailFullOutputFixtureState =
  | 'loading'
  | 'complete'
  | 'too_large'
  | 'unavailable'
  | 'error';

const FIXTURE_STATES = ['loading', 'complete', 'too_large', 'unavailable', 'error'] as const;

export function isPartDetailFullOutputFixtureState(
  value: string | undefined
): value is PartDetailFullOutputFixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const PREVIEW_OUTPUT = 'preview output: the first lines of a large tool result.';
const COMPLETE_OUTPUT = [
  'complete output: the full stored tool result.',
  '',
  'line 1: full output body',
  'line 2: full output body',
  'line 3: full output body',
].join('\n');

function makePart(output: string, previewMarker: boolean): ToolPart {
  const part: ToolPart = {
    id: 'part-detail-full-output',
    sessionID: 'part-detail-full-output-fixture',
    messageID: 'part-detail-full-output-message',
    type: 'tool',
    callID: 'part-detail-full-output-call',
    tool: 'bash',
    state: {
      status: 'completed',
      input: { command: 'cat big.log' },
      output,
      title: 'cat big.log',
      metadata: {},
      time: { start: 1, end: 2 },
    },
  };
  if (!previewMarker) {
    return part;
  }
  const cloudDetail = {
    version: 1,
    revision: 7,
    omitted: ['output'],
    omittedCount: 1,
    omittedBytes: 50_000,
  };
  const marked: ToolPart & { cloudDetail: typeof cloudDetail } = { ...part, cloudDetail };
  return marked;
}

const previewPart = makePart(PREVIEW_OUTPUT, true);
const completePart = makePart(COMPLETE_OUTPUT, false);

const NOTICE_STATE = {
  loading: { status: 'loading' },
  too_large: { status: 'too_large' },
  unavailable: { status: 'unavailable' },
  error: { status: 'error' },
} satisfies Record<Exclude<PartDetailFullOutputFixtureState, 'complete'>, ToolDetailState>;

const noop = () => undefined;

/**
 * Development-only renderer for the Part Detail full-output states. The design
 * gate opens `loading`, `complete`, `too_large`, `unavailable` and `error`
 * through `kiloapp:///dev/part-detail-full-output-fixture/<state>`, so each
 * state can be measured without a backend.
 */
export function PartDetailFullOutputFixture({
  state,
}: Readonly<{ state: PartDetailFullOutputFixtureState }>) {
  const part = state === 'complete' ? completePart : previewPart;
  const notice =
    state === 'complete' ? undefined : (
      <ToolPartDetailNotice state={NOTICE_STATE[state]} onRetry={noop} />
    );
  return (
    <View className="flex-1 bg-background">
      <PartDetailSheetView visible part={part} onClose={noop} notice={notice} />
    </View>
  );
}
