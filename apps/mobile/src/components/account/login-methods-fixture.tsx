import { LoginMethodsView } from './login-methods-screen';

const FIXTURE_CONNECTED_APPS_URL =
  'https://issuer.example.test/signin/apps?account=00000000-0000-4000-8000-000000000001';

const HAPPY_PROVIDERS = [
  { provider: 'github', email: 'ada@example.com' },
  { provider: 'google', email: 'ada@example.com' },
] as const;

const noop = () => undefined;

/**
 * Development-only renderer for the Sign-in methods screen. The design gate
 * opens `happy` and `empty` through
 * `kiloapp:///dev/login-methods-fixture/<state>`, so both states can be
 * measured without a backend or a signed-in session.
 */
export function LoginMethodsFixture({ state }: Readonly<{ state: 'happy' | 'empty' }>) {
  return (
    <LoginMethodsView
      providers={state === 'empty' ? [] : HAPPY_PROVIDERS}
      isPending={false}
      isError={false}
      isFetching={false}
      connectedAppsUrl={FIXTURE_CONNECTED_APPS_URL}
      onRetry={noop}
      onOpenConnectedApps={noop}
      onOpenConnectedAccounts={noop}
    />
  );
}
