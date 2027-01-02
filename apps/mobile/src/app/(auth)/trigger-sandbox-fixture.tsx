import { type SandboxAllocation } from '@kilocode/app-shared/cloud-agent';
import { Redirect, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollView, View } from 'react-native';

import { TriggerSandboxField } from '@/components/cloud-triggers/trigger-sandbox-field';
import { ScreenHeader } from '@/components/screen-header';
import { type TriggerSandboxSelection } from '@/lib/cloud-triggers/trigger-sandbox';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

const FIXTURE_STATES = ['automatic', 'selected', 'sheet', 'unavailable', 'error'] as const;
type FixtureState = (typeof FIXTURE_STATES)[number];

function isFixtureState(value: string | undefined): value is FixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const SELECTION: TriggerSandboxSelection = {
  enabled: true,
  defaultDestination: {
    provider: { id: 'cloudflare-containers', account: 'kilo' },
    instanceType: 'standard-3',
  },
  effectiveDestination: {
    provider: { id: 'cloudflare-containers', account: 'kilo' },
    instanceType: 'standard-3',
  },
  options: [
    {
      allocation: {
        provider: { id: 'aws-ec2', account: 'byoc' },
        instanceType: 'm7i.large',
      },
    },
    {
      allocation: {
        provider: { id: 'cloudflare-containers', account: 'kilo' },
        instanceType: 'standard-3',
      },
    },
    {
      allocation: {
        provider: { id: 'cloudflare-containers', account: 'kilo' },
        instanceType: 'standard-4',
      },
    },
  ],
};

type FixtureConfig = Readonly<{
  mode: 'create' | 'edit';
  allocation: SandboxAllocation | null;
  initial: SandboxAllocation | null;
  canSet: boolean;
  selection: TriggerSandboxSelection | undefined;
  error: boolean;
  open: boolean;
}>;

function fixtureConfig(state: FixtureState): FixtureConfig {
  switch (state) {
    case 'automatic': {
      return {
        mode: 'create',
        allocation: null,
        initial: null,
        canSet: true,
        selection: SELECTION,
        error: false,
        open: false,
      };
    }
    case 'selected': {
      return {
        mode: 'create',
        allocation: 'aws-ec2-8g',
        initial: null,
        canSet: true,
        selection: SELECTION,
        error: false,
        open: false,
      };
    }
    case 'sheet': {
      return {
        mode: 'create',
        allocation: 'cloudflare-containers-standard-4',
        initial: null,
        canSet: true,
        selection: SELECTION,
        error: false,
        open: true,
      };
    }
    case 'unavailable': {
      return {
        mode: 'edit',
        allocation: 'isolated-standard',
        initial: 'isolated-standard',
        canSet: true,
        selection: SELECTION,
        error: false,
        open: true,
      };
    }
    case 'error': {
      return {
        mode: 'create',
        allocation: null,
        initial: null,
        canSet: false,
        selection: undefined,
        error: true,
        open: false,
      };
    }
    default: {
      return {
        mode: 'create',
        allocation: null,
        initial: null,
        canSet: true,
        selection: SELECTION,
        error: false,
        open: false,
      };
    }
  }
}

function TriggerSandboxFixture({ fixtureState }: Readonly<{ fixtureState: FixtureState }>) {
  const { t } = useTranslation();
  const config = fixtureConfig(fixtureState);
  const [allocation, setAllocation] = useState<SandboxAllocation | null>(config.allocation);
  const [open, setOpen] = useState(config.open);
  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('cloudAgent.triggers.title')} />
      <ScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
      >
        <TriggerSandboxField
          mode={config.mode}
          sandboxAllocation={allocation}
          initialSandboxAllocation={config.initial}
          canSetSandboxAllocation={config.canSet}
          sandboxSelection={config.selection}
          isLoadingCapabilities={false}
          hasCapabilitiesError={config.error}
          onRetryCapabilities={() => undefined}
          onSandboxAllocationChange={setAllocation}
          open={open}
          onOpenChange={setOpen}
        />
        <View className="h-12" />
      </ScrollView>
    </View>
  );
}

/**
 * Development-only route for the design gate: the trigger form's sandbox
 * selector in its Automatic, selected, sheet, unavailable and error states.
 */
export default function TriggerSandboxFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();

  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }

  const fixtureState: FixtureState = isFixtureState(state) ? state : 'automatic';
  return <TriggerSandboxFixture key={fixtureState} fixtureState={fixtureState} />;
}
