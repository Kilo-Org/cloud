/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { type MobileRouter } from '@kilocode/trpc/mobile';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createTRPCClient, httpLink } from '@trpc/client';
import { Redirect } from 'expo-router';
import { useMemo, useState } from 'react';

import { ProfileEditScreen } from '@/components/account/profile-edit-screen';
import { PROFILE_AVATAR_QUERY_KEY, type ProfileSummary } from '@/lib/avatar-upload';
import { TRPCProvider } from '@/lib/trpc';

const FIXTURE_AVATAR_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAIAAAACACAMAAAD04JH5AAAA5FBMVEVgpfplp/V5r+eVu9O0' +
  'yL3R1Kno3Zj344385opwq+6fv8zj25v95opipviNt9lipfiCs+G8y7h3run85YqKtttgpPlm' +
  'nvNwlOh9h9qLeMyaabypWau2TJ3CP5DNNIXULn7YKXnbJ3dho/huluuEf9OhYbTFPY5uluqO' +
  'dcm6SJl0j+OgYrRrme2XbL93jeG3S5x5it7FPY1xkue8RZdjofaeZLaSccRiovesVqhkoPW+' +
  'RJVjofXCQJG4SpuhYrSDgNRom/CrV6lzkeW0TqCVbsHTLn5pm/B+hdmYar2xUaLGO4zULX0g' +
  'jcELAAACbklEQVR42u2Zh1ICUQxFd1lgBULVtbdgV8TeC/b6//+jKzqOOsorCZlxcn7g3H37' +
  'ahIEiqIoiqIoiuJKmImyuXw8EOdz2SgT9tleKJbgK6VioW/2cuW7/T1DpdwPfTWC34mq7P5a' +
  'DH8R13j1YR16Ueecj43Bnn6AwQabf8hAnzLE5I8M/a9zUdjPk8B0/Ln+QsPKD0A9E0OT+f9l' +
  'LRCvxt7r/zt1Un/N2g9QI/RXY4cAMeG5YLMCP6Fbi2UnPwDZ6VxxDFChClByDFAi8hcc/QBE' +
  't7Sic4Ci7B+g+gehsx+AZD/OeATIUARw24W6kOxFWY8AWYoAOY8AOYoAeY8AeYoALifhBzFF' +
  'AA8/wL8YAfE5IL4KxPcB8Z1Q/CwQPw3F7wPyNyLxO6H4rVj+XSD+MhJ/G8q/jsXrA/IVEvka' +
  'kXiVTL5OKF8pla8Vy1fL5fsF8h2TQLxnFMh3zQLxvuEbsp3TLu+9Y5DpHSuKoiiKogiTDI+M' +
  'jo1PTE5Nz8zi7Mz01OTE+NjoyHDSB3dzbn5hEX9jcWF+rsn44UvLK9ibleUljqFIVtcM5B+s' +
  'rRJnaK1b2Lust+g+vr1hrU/ZaNMMw+aWkz5la9Nfv73jrE/Z2fbT7+556VP2dj38bW99SttV' +
  'n+yT+BH33SbjwSGRH/HwwMF/dEzmRzw+svafnBL6EU9PLP3NM1I/4pnlIXVO7Ec8t/J3yP2I' +
  'HQv/BYMf8cI8wCVLgEtj/xWLH/HKNMA1U4BrQ3+LyY9oeEe5YQtwY+RPbtkC3BqdSndsfsQ7' +
  'kwD3jAHuTQI8MAZ4MAnwyBjg0STAE2OAJ5MAz4wBnn/YXgB65rZyPpq8awAAAABJRU5ErkJg' +
  'gg==';
const FIXTURE_PROFILE: ProfileSummary = {
  avatarUrl: `data:image/png;base64,${FIXTURE_AVATAR_PNG_BASE64}`,
  name: 'Ada Lovelace',
  email: 'ada@example.com',
};

const FIXTURE_LINKS = {
  linkedinUrl: 'https://www.linkedin.com/in/ada',
  githubUrl: 'https://github.com/ada',
};

function fixtureResponse(value: unknown): Response {
  // eslint-disable-next-line unicorn/prefer-response-static-json -- React Native's fetch polyfill has no static Response.json.
  return new Response(JSON.stringify({ result: { data: value } }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function createFixtureClient() {
  return createTRPCClient<MobileRouter>({
    links: [
      httpLink({
        url: 'http://profile-edit-fixture.invalid/api/trpc',
        fetch: async (input, init) => {
          await Promise.resolve();
          const url = input instanceof Request ? input.url : input.toString();
          if (init?.method !== 'GET') {
            throw new Error('Profile edit fixture does not allow writes');
          }
          if (url.includes('/user.getProfileLinks')) {
            return fixtureResponse(FIXTURE_LINKS);
          }
          throw new Error(`Read not provided by profile edit fixture: ${url}`);
        },
      }),
    ],
  });
}

/**
 * Development-only route for the design gate: the Edit profile screen against
 * fixed profile answers, including the profile photo controls. The development
 * fixture path in `src/app/+native-intent.tsx` maps to it, and a release build
 * refuses the path outright so the fixture is never reachable while signed out.
 */
export default function ProfileEditFixtureRoute() {
  const [queryClient] = useState(() => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    client.setQueryData(PROFILE_AVATAR_QUERY_KEY, FIXTURE_PROFILE);
    return client;
  });
  const trpcClient = useMemo(() => createFixtureClient(), []);
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  return (
    <QueryClientProvider client={queryClient}>
      <TRPCProvider trpcClient={trpcClient} queryClient={queryClient}>
        <ProfileEditScreen />
      </TRPCProvider>
    </QueryClientProvider>
  );
}
