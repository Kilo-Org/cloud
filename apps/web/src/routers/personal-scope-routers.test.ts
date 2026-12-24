import type { User } from '@kilocode/db/schema';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { creditsRouter } from '@/routers/credits-router';
import { modelPreferencesRouter } from '@/routers/model-preferences-router';
import { moderationRouter } from '@/routers/moderation-router';
import { createUtsBearerCallerForUser } from '@/routers/test-utils';
import { userRouter } from '@/routers/user-router';

const REFUSED = { code: 'FORBIDDEN', message: 'Organization does not match the credential' };

/** Open to every credential: public copy, the caller's own identity, and its own sign-out. */
const USER_PROCEDURES_FOR_EVERY_CREDENTIAL = [
  'getPaidCreditPolicy',
  'getMe',
  'revokeCurrentDeviceSession',
];
/** Procedures that take an organization, so their scope is checked against the parsed input. */
const USER_PROCEDURES_WITH_ORGANIZATION = [
  'linkAuthProvider',
  'getCreditPurchaseHistory',
  'getCreditPurchaseConfirmation',
  'getCreditPurchaseReceipt',
  'getContextBalance',
  'registerActivityToken',
];

const personalProcedures: [router: string, procedure: string][] = [
  ...Object.keys(moderationRouter._def.procedures).map((name): [string, string] => [
    'moderation',
    name,
  ]),
  ...Object.keys(creditsRouter._def.procedures).map((name): [string, string] => ['credits', name]),
  ...Object.keys(modelPreferencesRouter._def.procedures)
    .filter(name => name !== 'get')
    .map((name): [string, string] => ['modelPreferences', name]),
  ...Object.keys(userRouter._def.procedures)
    .filter(
      name =>
        !USER_PROCEDURES_FOR_EVERY_CREDENTIAL.includes(name) &&
        !USER_PROCEDURES_WITH_ORGANIZATION.includes(name)
    )
    .map((name): [string, string] => ['user', name]),
];

describe('organization-bound credentials on personal procedures', () => {
  let user: User;

  beforeAll(async () => {
    user = await insertTestUser();
  });

  const organizationCaller = () =>
    createUtsBearerCallerForUser(user.id, { signedOrganizationId: crypto.randomUUID() });

  it.each(personalProcedures)('refuses %s.%s', async (router, procedure) => {
    const caller = await organizationCaller();
    const call: () => Promise<unknown> = Reflect.get(Reflect.get(caller, router), procedure);
    await expect(call()).rejects.toMatchObject(REFUSED);
  });

  it('refuses an optional-organization procedure that names no organization', async () => {
    const caller = await organizationCaller();
    const transactionId = crypto.randomUUID();
    const window = { startDate: '2026-01-01T00:00:00.000Z', endDate: '2026-01-02T00:00:00.000Z' };
    const calls: Record<string, () => Promise<unknown>> = {
      getCreditPurchaseHistory: () => caller.user.getCreditPurchaseHistory({}),
      getCreditPurchaseConfirmation: () =>
        caller.user.getCreditPurchaseConfirmation({ transactionId }),
      getCreditPurchaseReceipt: () => caller.user.getCreditPurchaseReceipt({ transactionId }),
      getContextBalance: () => caller.user.getContextBalance({}),
      registerActivityToken: () =>
        caller.user.registerActivityToken({
          token: 'a'.repeat(64),
          kind: 'ios_push_to_start',
          platform: 'ios',
          organizationId: null,
        }),
      modelPreferences: () => caller.modelPreferences.get(),
      modelSelector: () => caller.models.selectorList({}),
      spendAlertsGet: () => caller.spendAlerts.get({}),
      byokFallbackRead: () => caller.byok.getKiloCreditsFallback({}),
      byokFallbackWrite: () => caller.byok.setKiloCreditsFallback({ enabled: false }),
      codeReviewRate: () => caller.computeBilling.codeReviewRate({}),
      charges: () => caller.computeBilling.charges(window),
      sessionCharges: () =>
        caller.computeBilling.sessionCharges({
          cloudAgentSessionId: `workspace_${crypto.randomUUID()}`,
        }),
      cloudAgentFeedback: () =>
        caller.cloudAgentNextFeedback.create({ feedback_text: 'personal feedback' }),
    };
    for (const [name, call] of Object.entries(calls)) {
      await expect(call().then(() => `${name} was admitted`)).rejects.toMatchObject(REFUSED);
    }
  });

  it('keeps personal credentials working', async () => {
    const caller = await createUtsBearerCallerForUser(user.id);
    await expect(caller.modelPreferences.get()).resolves.toEqual({
      favorites: [],
      lastSelected: null,
    });
    await expect(caller.user.getContextBalance({})).resolves.toMatchObject({ balance: 0 });
    await expect(caller.moderation.listHiddenUsers()).resolves.toBeDefined();
  });
});
