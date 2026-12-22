/* oxlint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { ScreenHeader } from '@/components/screen-header';
import { SheetScrollView } from '@/components/tab-screen';
import { Skeleton } from '@/components/ui/skeleton';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

import { BitbucketWorkspacePickerView } from './bitbucket-workspace-picker';

const STATES = ['happy', 'waiting', 'empty', 'loading', 'error'] as const;
type FixtureState = (typeof STATES)[number];

const WORKSPACES = [
  { uuid: 'workspace-fixture-a', slug: 'acme-platform', name: 'Acme Platform' },
  { uuid: 'workspace-fixture-b', slug: 'acme-labs', name: 'Acme Labs' },
];

function normalizeState(state: string | undefined): FixtureState {
  return STATES.find(candidate => candidate === state) ?? 'happy';
}

function statusFor(active: FixtureState) {
  if (active === 'waiting') {
    return { canSelectWorkspace: false, availableWorkspaces: [] };
  }
  if (active === 'empty') {
    return { canSelectWorkspace: true, availableWorkspaces: [] };
  }
  return { canSelectWorkspace: true, availableWorkspaces: WORKSPACES };
}

/**
 * Development-only renderer for the Bitbucket workspace picker. Each
 * design-gate link selects one still state (`happy`, `waiting`, `empty`,
 * `loading`, `error`) so every layout and state can be measured without a
 * backend or a signed-in session.
 */
export function BitbucketWorkspacePickerFixture({ state }: Readonly<{ state?: string }>) {
  const { t } = useTranslation();
  const active = normalizeState(state);
  const [selectedWorkspaceKey, setSelectedWorkspaceKey] = useState(
    'workspace-fixture-a:acme-platform'
  );
  const status = statusFor(active);
  const feedback =
    active === 'error'
      ? {
          status: 'failed' as const,
          failure: {
            kind: 'select-failed' as const,
            message: t('codeReviewer.bitbucketWorkspacePicker.selectFailed'),
          },
        }
      : { status: 'idle' as const };

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('codeReviewer.bitbucketWorkspacePicker.title')} />
      <SheetScrollView
        className="flex-1 bg-background"
        contentContainerClassName={SCREEN_BODY_CLASS}
      >
        {active === 'loading' ? (
          <View className="gap-5">
            <Skeleton className="h-16 rounded-xl" />
            <View className="gap-2">
              <Skeleton className="h-12 rounded-xl" />
              <Skeleton className="h-12 rounded-xl" />
            </View>
            <Skeleton className="h-11 rounded-md" />
          </View>
        ) : (
          <BitbucketWorkspacePickerView
            organizationName="Acme"
            status={status}
            selectedWorkspaceKey={selectedWorkspaceKey}
            onSelectWorkspace={setSelectedWorkspaceKey}
            feedback={feedback}
            onSelect={() => undefined}
          />
        )}
      </SheetScrollView>
    </View>
  );
}
