import type { SignInDeps } from '../../src/signin/deps';
import type { DeviceDeps } from '../../src/signin/device/authorization';
import type { SignInMethods } from '../../src/signin/flows';
import { readSignInConfig } from '../../src/signin/providers/config';
import type { ProviderSignInStore } from '../../src/signin/providers/store';
import type { SignInAccess, SignInStore } from '../../src/signin/store';
import type { TicketDeps } from '../../src/tickets/routes';
import type { TicketAccess, TicketStore } from '../../src/tickets/store';
import { signInInput } from '../secrets-support';
import { testScopes, unexpectedStore } from './oauth-support';
import { config, noSignInMethods } from './test-env';

/** Helpers for the sign-in runtime tests: recording sign-in and ticket stores, requests. */

export type Call = { method: string; input: unknown[] };

/**
 * One store method that answers with `run` and records each call. A method the test does not
 * implement fails the request, so a test sees any statement the endpoint was not meant to run.
 */
function recorded<Input extends unknown[], Output>(
  method: string,
  calls: Call[],
  run: ((...input: Input) => Promise<Output>) | undefined
): (...input: Input) => Promise<Output> {
  return async (...input) => {
    calls.push({ method, input });
    if (run === undefined) throw new Error(`unexpected ${method} call`);
    return await run(...input);
  };
}

export function fakeSignIn(implementation: Partial<SignInStore> = {}) {
  const calls: Call[] = [];
  const store: SignInStore = {
    readSession: recorded('readSession', calls, implementation.readSession),
    cliOrgPreflight: recorded('cliOrgPreflight', calls, implementation.cliOrgPreflight),
    endSessionWithBackchannelLogouts: recorded(
      'endSessionWithBackchannelLogouts',
      calls,
      implementation.endSessionWithBackchannelLogouts
    ),
    createChallenge: recorded('createChallenge', calls, implementation.createChallenge),
    createEmailChallenge: recorded(
      'createEmailChallenge',
      calls,
      implementation.createEmailChallenge
    ),
    consumeEmailChallenge: recorded(
      'consumeEmailChallenge',
      calls,
      implementation.consumeEmailChallenge
    ),
    countEmailNetworkStart: recorded(
      'countEmailNetworkStart',
      calls,
      implementation.countEmailNetworkStart
    ),
    countEmailStartAttestationAttempt: recorded(
      'countEmailStartAttestationAttempt',
      calls,
      implementation.countEmailStartAttestationAttempt
    ),
    readAssertion: recorded('readAssertion', calls, implementation.readAssertion),
    completeSignIn: recorded('completeSignIn', calls, implementation.completeSignIn),
    completeStepUp: recorded('completeStepUp', calls, implementation.completeStepUp),
    createSecretCrudConfirmation: recorded(
      'createSecretCrudConfirmation',
      calls,
      implementation.createSecretCrudConfirmation
    ),
    readSecretCrudConfirmation: recorded(
      'readSecretCrudConfirmation',
      calls,
      implementation.readSecretCrudConfirmation
    ),
    completeSecretCrudConfirmation: recorded(
      'completeSecretCrudConfirmation',
      calls,
      implementation.completeSecretCrudConfirmation
    ),
    recordPasskeyFailure: recorded(
      'recordPasskeyFailure',
      calls,
      implementation.recordPasskeyFailure
    ),
    registerPasskey: recorded('registerPasskey', calls, implementation.registerPasskey),
    readPasskeySignal: recorded('readPasskeySignal', calls, implementation.readPasskeySignal),
    createDeviceCode: recorded('createDeviceCode', calls, implementation.createDeviceCode),
    readDeviceEntrySession: recorded(
      'readDeviceEntrySession',
      calls,
      implementation.readDeviceEntrySession
    ),
    readDeviceCode: recorded('readDeviceCode', calls, implementation.readDeviceCode),
    decideDeviceCode: recorded('decideDeviceCode', calls, implementation.decideDeviceCode),
    exchangeDeviceCode: recorded('exchangeDeviceCode', calls, implementation.exchangeDeviceCode),
  };
  const access: SignInAccess = work => work(store);
  const deps: SignInDeps = {
    config,
    signIn: access,
    methods: noSignInMethods,
    secretCrudChallenge: async () => null,
  };
  return { deps, calls };
}

/**
 * Sign-in methods whose SSO is on, whose domain start is available, and whose flow store stores
 * one flow: the answer of a sign-in start that a stale SSO session makes without a form.
 */
export function ssoStartMethods(
  ssoStartAvailable: (domain: string) => Promise<boolean>,
  startFlow: ProviderSignInStore['startFlow'] = async () => ({
    outcome: 'started',
    workosConnectionId: 'conn_1',
  })
): SignInMethods {
  const unexpected = async (): Promise<never> => {
    throw new Error('the device page reads no other provider store method');
  };
  const store: ProviderSignInStore = {
    startFlow,
    settleEmailStart: unexpected,
    readFlow: unexpected,
    reserveExchangeAttempt: unexpected,
    consumeFlow: unexpected,
    completeFlow: unexpected,
    localSignInOwner: unexpected,
    startEmail: unexpected,
    verifyEmailCode: unexpected,
    readRecoveryDeadline: unexpected,
    completeEmailLink: unexpected,
    finishResolvedEmail: unexpected,
    readEmailLink: unexpected,
    beginSignUp: unexpected,
    readSignUp: unexpected,
    consumeSignUp: unexpected,
    completeSignUp: unexpected,
  };
  return {
    config,
    settings: readSignInConfig(
      signInInput({ SIGNIN_WORKOS_CLIENT_ID: 'client_workos', SIGNIN_WORKOS_API_KEY: 'sk_test' }),
      config
    ),
    store: work => work(store),
    email: { status: 'off' },
    ssoStartAvailable,
  };
}

/** A synthetic user-code secret: 32 bytes of zeros in base64url. */
export const USER_CODE_SECRET = 'A'.repeat(43);

export const unexpectedDeviceClient = async (): Promise<never> => {
  throw new Error('unexpected device client lookup');
};

export function deviceDeps(signIn: SignInDeps): DeviceDeps {
  return {
    ...signIn,
    userCodeSecret: USER_CODE_SECRET,
    scopes: testScopes,
    thirdParty: { clients: unexpectedDeviceClient, store: unexpectedStore },
  };
}

export function fakeTickets(implementation: Partial<TicketStore> = {}) {
  const calls: Call[] = [];
  const store: TicketStore = {
    issue: recorded('issue', calls, implementation.issue),
    issueForScope: recorded('issueForScope', calls, implementation.issueForScope),
    redeem: recorded('redeem', calls, implementation.redeem),
  };
  const access: TicketAccess = work => work(store);
  const deps: TicketDeps = { config, tickets: access };
  return { deps, calls };
}

/** The issuer origin the sign-in pages run on in the test config. */
export const ORIGIN = new URL(config.endpoints.issuer).origin;

let pageCaller = 0;

/**
 * A JSON POST from a sign-in page: same origin, the session cookie when given. Each request comes
 * from its own client address, so its own anonymous write windows, unless `clientIp` names one.
 */
export function pageJson(
  path: string,
  body: unknown,
  options: {
    cookie?: string;
    origin?: string | null;
    contentType?: string;
    clientIp?: string;
  } = {}
): Request {
  pageCaller += 1;
  const headers: Record<string, string> = {
    'Content-Type': options.contentType ?? 'application/json',
    'CF-Connecting-IP':
      options.clientIp ?? `10.200.${(pageCaller >> 8) & 0xff}.${pageCaller & 0xff}`,
  };
  if (options.origin !== null) headers.Origin = options.origin ?? ORIGIN;
  if (options.cookie !== undefined) headers.Cookie = `__Host-uts_session=${options.cookie}`;
  return new Request(`${config.endpoints.issuer}${path}`, {
    method: 'POST',
    body: JSON.stringify(body),
    headers,
  });
}

/** A form POST from a sign-in page: same origin unless given, the session cookie when given. */
export function pageForm(
  path: string,
  fields: Record<string, string>,
  options: { cookie?: string; origin?: string; clientIp?: string } = {}
): Request {
  const headers: Record<string, string> = {
    'Content-Type': 'application/x-www-form-urlencoded',
    Origin: options.origin ?? ORIGIN,
  };
  if (options.cookie !== undefined) headers.Cookie = `__Host-uts_session=${options.cookie}`;
  if (options.clientIp !== undefined) headers['CF-Connecting-IP'] = options.clientIp;
  return new Request(`${config.endpoints.issuer}${path}`, {
    method: 'POST',
    body: new URLSearchParams(fields).toString(),
    headers,
  });
}
