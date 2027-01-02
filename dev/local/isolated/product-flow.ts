import { randomUUID } from 'node:crypto';
import { BrowserClient, driveToCallback } from './oidc';

export type WebSessionJourney = {
  signedOutProfileStatus: number;
  signedIn: boolean;
  onboardingStatus: boolean | string;
  onboardingRedirect: string | null;
  profileStatus: number;
  userId: string;
  email: string;
  organizationId: string | null;
  balance: number;
  balanceStatus: number;
  policyStatus: number;
  catalogStatus: number;
  deterministicModelIds: string[];
  cookieHeader: string;
};

async function finishWebSignIn(input: {
  browser: BrowserClient;
  callbackUrl: URL;
  web: string;
  webOrigin: string;
  email: string;
  signedOutProfileStatus: number;
  log: (message: string) => void;
}): Promise<WebSessionJourney> {
  const { browser, web, log } = input;
  log(`web sign-in callback reached: ${input.callbackUrl.pathname}`);
  const callback = await browser.navigate({
    startUrl: input.callbackUrl,
    formReferer: `${web}/users/sign_in`,
    maxSteps: 12,
    selectForm: ([form]) =>
      form?.fields.every(field => field.type === 'submit') ? { form } : undefined,
  });
  if (callback.url.pathname.startsWith('/api/auth/uts/callback')) {
    throw new Error(
      `Web sign-in callback did not complete (${callback.response.status}): ${callback.body
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .slice(0, 400)}`
    );
  }

  const verification = await browser.request(`${web}/api/auth/account-verification`, {
    method: 'POST',
    headers: {
      origin: web,
      referer: `${web}/account-verification`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ telemetryId: `local-isolated-${randomUUID()}` }),
  });
  const verificationBody = (await verification.json().catch(() => ({}))) as {
    status?: boolean | string | null;
    redirectUrl?: string | null;
    error?: string;
  };
  if (
    verification.status !== 200 ||
    verificationBody.status === null ||
    verificationBody.status === undefined ||
    verificationBody.status === false
  ) {
    throw new Error(
      `Account verification failed (${verification.status}): ${JSON.stringify(verificationBody)}`
    );
  }

  const profileResponse = await browser.request(`${web}/api/profile`);
  const profile = (await profileResponse.json()) as {
    user?: { id: string; email: string };
    organizations?: Array<{ id: string }>;
    error?: string;
  };
  if (profileResponse.status !== 200 || profile.user === undefined) {
    throw new Error(`Profile fetch failed (${profileResponse.status}): ${JSON.stringify(profile)}`);
  }
  const balanceResponse = await browser.request(`${web}/api/profile/balance`);
  const balanceBody = (await balanceResponse.json()) as { balance?: number };
  const organizationId = profile.organizations?.[0]?.id ?? null;

  let policyStatus = 0;
  if (organizationId !== null) {
    const policy = await browser.request(`${web}/api/organizations/${organizationId}/guardrails`);
    policyStatus = policy.status;
  }
  const catalog = await browser.request(`${web}/api/openrouter/models`);
  const catalogText = await catalog.text();
  let deterministicModelIds: string[] = [];
  try {
    const parsed = JSON.parse(catalogText) as { data?: Array<{ id?: string }> };
    deterministicModelIds = (parsed.data ?? [])
      .map(model => model.id)
      .filter((id): id is string => typeof id === 'string' && /fake|deterministic/i.test(id));
  } catch {
    deterministicModelIds = [];
  }

  return {
    signedOutProfileStatus: input.signedOutProfileStatus,
    signedIn: true,
    onboardingStatus: verificationBody.status,
    onboardingRedirect: verificationBody.redirectUrl ?? null,
    profileStatus: profileResponse.status,
    userId: profile.user.id,
    email: profile.user.email,
    organizationId,
    balance: typeof balanceBody.balance === 'number' ? balanceBody.balance : 0,
    balanceStatus: balanceResponse.status,
    policyStatus,
    catalogStatus: catalog.status,
    deterministicModelIds,
    cookieHeader: browser.jar.header(),
  };
}

export async function signInAndOnboardWebUser(input: {
  webOrigin: string;
  utsOrigin: string;
  email: string;
  getCode: (email: string) => Promise<string>;
  log?: (message: string) => void;
}): Promise<WebSessionJourney> {
  const log = input.log ?? (() => undefined);
  const web = input.webOrigin.replace(/\/$/, '');
  const browser = new BrowserClient(web, log);
  const signedOutProfile = await browser.request(`${web}/api/profile`);
  if (signedOutProfile.status === 200) {
    throw new Error('Expected the isolated instance to start signed out');
  }

  const { url: authorizeUrl } = await browser.navigate({
    startUrl: new URL('/api/auth/uts/start', web),
    initialRequest: {
      method: 'POST',
      headers: {
        origin: web,
        referer: `${web}/users/sign_in`,
        'content-type': 'application/x-www-form-urlencoded',
        'sec-fetch-site': 'same-origin',
        'sec-fetch-mode': 'navigate',
        'sec-fetch-dest': 'document',
      },
      body: '',
    },
    handoffOrigin: input.utsOrigin,
    formReferer: `${web}/users/sign_in`,
    maxSteps: 12,
    selectForm: ([form]) => form && { form },
  });

  const callbackUrl = await driveToCallback({
    browser,
    startUrl: authorizeUrl.toString(),
    utsOrigin: input.utsOrigin,
    callbackOrigin: web,
    email: input.email,
    getCode: input.getCode,
    stopBeforeCallback: true,
  });
  return await finishWebSignIn({
    browser,
    callbackUrl,
    web,
    webOrigin: input.webOrigin,
    email: input.email,
    signedOutProfileStatus: signedOutProfile.status,
    log,
  });
}
