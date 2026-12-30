import { randomUUID } from 'node:crypto';
import { BrowserClient, driveToCallback, parseForms } from './oidc';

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

async function followWebRedirects(
  browser: BrowserClient,
  startUrl: URL,
  webOrigin: string
): Promise<{ response: Response; url: URL; body: string }> {
  let url = startUrl;
  let response = await browser.request(url);
  for (let step = 0; step < 12; step += 1) {
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (location === null) break;
      const next = new URL(location, url);
      if (next.origin !== webOrigin) {
        throw new Error(`${url.pathname} redirected outside the web origin: ${next.origin}`);
      }
      url = next;
      response = await browser.request(url);
      continue;
    }
    break;
  }
  const body = await response.text();
  const refreshMatch =
    /<meta[^>]+http-equiv=["']refresh["'][^>]+content=["'][^"']*url=([^"'\s>]+)/i.exec(body);
  if (response.ok && refreshMatch?.[1] !== undefined) {
    const next = new URL(refreshMatch[1].replaceAll('&amp;', '&'), url);
    return await followWebRedirects(browser, next, webOrigin);
  }
  if (response.ok) {
    const form = parseForms(body, url)[0];
    if (form !== undefined && form.fields.every(field => field.type === 'submit')) {
      const submitted = await browser.submit(form, {
        postOrigin: webOrigin,
        referer: `${webOrigin}/users/sign_in`,
      });
      const location = submitted.headers.get('location');
      if (submitted.status >= 300 && submitted.status < 400 && location !== null) {
        return await followWebRedirects(browser, new URL(location, url), webOrigin);
      }
    }
  }
  return { response, url, body };
}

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
  const callback = await followWebRedirects(browser, input.callbackUrl, web);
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

  const startResponse = await browser.request(`${web}/api/auth/uts/start`, {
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
  });

  let authorizeUrl: URL | undefined;
  if (startResponse.status >= 300 && startResponse.status < 400) {
    const location = startResponse.headers.get('location');
    if (location === null) throw new Error('Web sign-in start returned no Location');
    authorizeUrl = new URL(location, web);
  } else {
    const body = await startResponse.text();
    const refreshMatch =
      /<meta[^>]+http-equiv=["']refresh["'][^>]+content=["'][^"']*url=([^"'\s>]+)/i.exec(body);
    if (refreshMatch?.[1] !== undefined) {
      authorizeUrl = new URL(refreshMatch[1].replaceAll('&amp;', '&'), web);
    } else {
      const url = new URL(`${web}/api/auth/uts/start`);
      const form = parseForms(body, url)[0];
      if (form === undefined) {
        throw new Error(
          `Web sign-in start returned ${startResponse.status} without an authorization handoff: ${body
            .replace(/<[^>]+>/g, ' ')
            .replace(/\s+/g, ' ')
            .slice(0, 400)}`
        );
      }
      const submitted = await browser.submit(form, {
        postOrigin: web,
        referer: `${web}/users/sign_in`,
      });
      const location = submitted.headers.get('location');
      if (submitted.status < 300 || submitted.status >= 400 || location === null) {
        throw new Error(`Web sign-in continuation returned ${submitted.status}`);
      }
      authorizeUrl = new URL(location, web);
    }
  }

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
