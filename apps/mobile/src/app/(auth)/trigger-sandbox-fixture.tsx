import { type SandboxAllocation } from '@kilocode/app-shared/cloud-agent';
import { Redirect, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { TriggerSandboxSheet } from '@/components/cloud-triggers/trigger-form-agent';
import { ScreenHeader } from '@/components/screen-header';
import { type TriggerCapabilities } from '@/lib/cloud-triggers/use-trigger-options';

const STATES = ['loading', 'empty', 'error', 'happy', 'unavailable'] as const;
type FixtureState = (typeof STATES)[number];

type SandboxSelection = NonNullable<TriggerCapabilities['sandboxSelection']>;

const HAPPY_SELECTION: SandboxSelection = {
  enabled: true,
  defaultDestination: {
    provider: { id: 'cloudflare-containers', account: 'kilo' },
    instanceType: 'standard-3',
  },
  options: [
    {
      allocation: {
        provider: { id: 'aws-ec2', account: 'byoc' },
        instanceType: 'c7i.large',
      },
    },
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

const UNAVAILABLE_SELECTION: SandboxSelection = {
  enabled: true,
  options: [
    {
      allocation: {
        provider: { id: 'cloudflare-containers', account: 'kilo' },
        instanceType: 'standard-3',
      },
    },
  ],
};

function normalizeState(state: string | undefined): FixtureState {
  return STATES.find(candidate => candidate === state) ?? 'happy';
}

function fixtureSelection(active: FixtureState): SandboxSelection | undefined {
  if (active === 'happy') {
    return HAPPY_SELECTION;
  }
  if (active === 'unavailable') {
    return UNAVAILABLE_SELECTION;
  }
  if (active === 'empty') {
    return { enabled: true, options: [] };
  }
  return undefined;
}

function TriggerSandboxFixture({ state }: Readonly<{ state?: string }>) {
  const { t } = useTranslation();
  const active = normalizeState(state);
  const initialAllocation: SandboxAllocation | null =
    active === 'unavailable' ? 'aws-ec2-8g' : null;
  const [sandboxAllocation, setSandboxAllocation] = useState<SandboxAllocation | null>(
    initialAllocation
  );
  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('cloudAgent.triggers.sandbox')} />
      <TriggerSandboxSheet
        visible
        title={t('cloudAgent.triggers.sandbox')}
        sandboxAllocation={sandboxAllocation}
        initialSandboxAllocation={initialAllocation}
        selection={fixtureSelection(active)}
        isLoading={active === 'loading'}
        isError={active === 'error'}
        onSelect={setSandboxAllocation}
        onRetry={() => undefined}
        onClose={() => undefined}
      />
    </View>
  );
}

export default function TriggerSandboxFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  return <TriggerSandboxFixture key={state ?? 'happy'} state={state} />;
}
