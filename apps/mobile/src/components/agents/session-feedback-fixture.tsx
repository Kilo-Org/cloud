/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { SheetHeader } from '@/components/sheet-header';

import { SessionFeedbackSheetBody } from './session-feedback-sheet';

const STATES = ['loading', 'empty', 'error', 'happy', 'submitted', 'rate-limited'] as const;
type FixtureState = (typeof STATES)[number];

const HISTORY_ITEMS = [
  {
    id: '00000000-0000-4000-8000-000000000001',
    feedback_text:
      'The session context sheet is useful, but I would like to see recent feedback here too.',
    created_at: '2026-12-28T10:00:00.000Z',
  },
  {
    id: '00000000-0000-4000-8000-000000000002',
    feedback_text: 'Cloud Agent sessions resumed quickly after the connection dropped.',
    created_at: '2026-12-20T09:30:00.000Z',
  },
] as const;

function normalizeState(state: string | undefined): FixtureState {
  return STATES.find(candidate => candidate === state) ?? 'happy';
}

function historyFor(active: FixtureState) {
  if (active === 'loading') {
    return { status: 'loading' as const };
  }
  if (active === 'empty') {
    return { status: 'empty' as const };
  }
  if (active === 'error') {
    return { status: 'error' as const, onRetry: () => undefined };
  }
  return { status: 'happy' as const, items: HISTORY_ITEMS };
}

/**
 * Development-only renderer for the Cloud Agent feedback sheet states
 * (`loading`, `empty`, `error`, `happy`, `submitted`, `rate-limited`). Each
 * design-gate link opens one fixed state without touching a backend. The
 * sheet body renders inline rather than inside the native sheet window so the
 * design-gate probe can inspect the route's content.
 */
export function SessionFeedbackFixture({ state }: Readonly<{ state?: string }>) {
  const active = normalizeState(state);
  const { t } = useTranslation();
  const insets = useSafeAreaInsets();
  return (
    <View className="flex-1 bg-background" style={{ paddingTop: insets.top }}>
      <SheetHeader
        title={t('feedback.sendFeedback')}
        variant="close"
        onDone={() => undefined}
        topInset="ios-page-sheet"
      />
      <SessionFeedbackSheetBody
        resetToken={0}
        isPending={false}
        errorMessage={active === 'rate-limited' ? t('agentChat.feedback.rateLimited') : null}
        showSuccess={active === 'submitted'}
        history={historyFor(active)}
        onSubmit={() => undefined}
      />
      <View style={{ height: insets.bottom }} className="bg-background" />
    </View>
  );
}
