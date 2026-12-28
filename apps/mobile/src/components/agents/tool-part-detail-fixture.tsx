import { type ToolPart } from '@kilocode/cloud-agent-sdk';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { DetailScreenScrollView } from '@/components/detail-screen';
import { ScreenHeader } from '@/components/screen-header';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

import { MonoScrollSheetProvider } from './mono-scroll-block';
import { ToolDetailNotice } from './part-detail-sheet';
import { type ToolDetailState } from './tool-part-detail-state';
import { ToolPartDetailBody } from './tool-part-detail-body';

const FIXTURE_SHEET_CONTEXT = {
  mode: 'wrap' as const,
  track: () => () => undefined,
};

const FIXTURE_STATES = ['loading', 'complete', 'too-large', 'unavailable', 'error'] as const;
type FixtureState = (typeof FIXTURE_STATES)[number];

function normalizeState(state: string | undefined): FixtureState {
  return FIXTURE_STATES.find(candidate => candidate === state) ?? 'loading';
}

type CompletedState = Extract<ToolPart['state'], { status: 'completed' }>;

const COMPLETE_STATE: CompletedState = {
  status: 'completed',
  input: { command: 'cat build.log' },
  output: 'Build finished.\nAll 14 checks passed.',
  title: 'bash',
  metadata: {},
  time: { start: 1, end: 2 },
};

const COMPLETE_PART: ToolPart = {
  id: 'tool-part-detail-fixture',
  sessionID: 'ses_fixture',
  messageID: 'msg_fixture',
  type: 'tool',
  callID: 'call_fixture',
  tool: 'bash',
  state: COMPLETE_STATE,
};

type PreviewToolPart = ToolPart & { cloudDetail: Record<string, unknown> };

const PREVIEW_PART: PreviewToolPart = {
  ...COMPLETE_PART,
  state: { ...COMPLETE_STATE, output: 'Build finished. (truncated preview)' },
  cloudDetail: {
    version: 1,
    revision: 1,
    omitted: ['output'],
    omittedCount: 1,
    omittedBytes: 4096,
  },
};

function fixtureNoticeState(state: FixtureState): ToolDetailState | null {
  switch (state) {
    case 'loading': {
      return { status: 'loading' };
    }
    case 'too-large': {
      return { status: 'unavailable', reason: 'too_large' };
    }
    case 'unavailable': {
      return { status: 'unavailable', reason: 'access' };
    }
    case 'error': {
      return { status: 'error' };
    }
    case 'complete': {
      return null;
    }
    default: {
      return null;
    }
  }
}

/**
 * Development-only renderer for the previewed tool detail states. Each
 * design-gate link selects one still state (`loading`, `complete`,
 * `too-large`, `unavailable`, `error`) without touching a backend.
 */
export function ToolPartDetailFixture({ state }: Readonly<{ state?: string }>) {
  const { t } = useTranslation();
  const active = normalizeState(state);
  const notice = fixtureNoticeState(active);
  const part = active === 'complete' ? COMPLETE_PART : PREVIEW_PART;

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('common.details')} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <View className="gap-2">
          {notice ? <ToolDetailNotice state={notice} onRetry={() => undefined} /> : null}
          <MonoScrollSheetProvider value={FIXTURE_SHEET_CONTEXT}>
            <ToolPartDetailBody part={part} />
          </MonoScrollSheetProvider>
        </View>
      </DetailScreenScrollView>
    </View>
  );
}
