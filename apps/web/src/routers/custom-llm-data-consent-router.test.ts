import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { createCallerForRouter, createSessionCallerForRouter } from '@/routers/router-test-caller';
import { customLlmDataConsentRouter } from './custom-llm-data-consent-router';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { custom_llm_data_consents } from '@kilocode/db/schema';
import { eq } from 'drizzle-orm';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  deleteCustomLlmForTest,
  insertCustomLlmForTest,
  publicCustomLlmDefinition,
} from '@kilocode/web-shared/tests/helpers/custom-llm.helper';
import type { User } from '@kilocode/db/schema';

const testRouter = createTRPCRouter({ customLlmDataConsent: customLlmDataConsentRouter });

const CONSENT_MODEL_ID = 'Acme/Consent-Model';
const OPEN_MODEL_ID = 'acme/open-model';

let testUser: User;

async function consentRows(userNumericId: number) {
  return await db
    .select()
    .from(custom_llm_data_consents)
    .where(eq(custom_llm_data_consents.user_numeric_id, userNumericId));
}

describe('customLlmDataConsent', () => {
  beforeAll(async () => {
    testUser = await insertTestUser({
      google_user_email: 'custom-llm-data-consent-test@example.com',
      google_user_name: 'Custom LLM Data Consent Test User',
    });
    await insertCustomLlmForTest(
      CONSENT_MODEL_ID,
      publicCustomLlmDefinition(['acme'], {
        public: {
          inference_providers: ['acme'],
          description: 'A public custom LLM',
          require_data_consent: true,
        },
      })
    );
    await insertCustomLlmForTest(OPEN_MODEL_ID, publicCustomLlmDefinition(['acme']));
  });

  afterEach(async () => {
    await db
      .delete(custom_llm_data_consents)
      .where(eq(custom_llm_data_consents.user_numeric_id, testUser.user_numeric_id));
  });

  afterAll(async () => {
    await deleteCustomLlmForTest(CONSENT_MODEL_ID);
    await deleteCustomLlmForTest(OPEN_MODEL_ID);
  });

  it('stores one consent row and returns when it was given', async () => {
    const caller = await createSessionCallerForRouter(testRouter, testUser.id);
    const result = await caller.customLlmDataConsent.accept({
      modelId: CONSENT_MODEL_ID,
      kiloUserId: testUser.id,
    });

    const rows = await consentRows(testUser.user_numeric_id);
    expect(rows).toHaveLength(1);
    expect(rows[0].model_id).toBe(CONSENT_MODEL_ID);
    expect(result.consentedAt).toBe(new Date(rows[0].created_at).toISOString());
  });

  it('is idempotent and keeps the original consent date', async () => {
    const caller = await createSessionCallerForRouter(testRouter, testUser.id);
    const first = await caller.customLlmDataConsent.accept({
      modelId: CONSENT_MODEL_ID,
      kiloUserId: testUser.id,
    });
    const second = await caller.customLlmDataConsent.accept({
      modelId: CONSENT_MODEL_ID,
      kiloUserId: testUser.id,
    });

    expect(second.consentedAt).toBe(first.consentedAt);
    expect(await consentRows(testUser.user_numeric_id)).toHaveLength(1);
  });

  it('matches the model id case-insensitively and stores the actual public id', async () => {
    const caller = await createSessionCallerForRouter(testRouter, testUser.id);
    await caller.customLlmDataConsent.accept({
      modelId: CONSENT_MODEL_ID.toLowerCase(),
      kiloUserId: testUser.id,
    });
    await caller.customLlmDataConsent.accept({
      modelId: CONSENT_MODEL_ID.toUpperCase(),
      kiloUserId: testUser.id,
    });

    const rows = await consentRows(testUser.user_numeric_id);
    expect(rows.map(row => row.model_id)).toEqual([CONSENT_MODEL_ID]);
  });

  it('rejects a public model that does not require data consent', async () => {
    const caller = await createSessionCallerForRouter(testRouter, testUser.id);
    await expect(
      caller.customLlmDataConsent.accept({ modelId: OPEN_MODEL_ID, kiloUserId: testUser.id })
    ).rejects.toThrow(expect.objectContaining({ code: 'NOT_FOUND' }));
    expect(await consentRows(testUser.user_numeric_id)).toHaveLength(0);
  });

  it('rejects an unknown model id', async () => {
    const caller = await createSessionCallerForRouter(testRouter, testUser.id);
    await expect(
      caller.customLlmDataConsent.accept({
        modelId: 'acme/does-not-exist',
        kiloUserId: testUser.id,
      })
    ).rejects.toThrow(expect.objectContaining({ code: 'NOT_FOUND' }));
    expect(await consentRows(testUser.user_numeric_id)).toHaveLength(0);
  });

  it('refuses a consent from an API token', async () => {
    const caller = await createCallerForRouter(testRouter, testUser.id);

    await expect(
      caller.customLlmDataConsent.accept({ modelId: CONSENT_MODEL_ID, kiloUserId: testUser.id })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await consentRows(testUser.user_numeric_id)).toHaveLength(0);
  });

  it('refuses a consent from a page that showed another account', async () => {
    const caller = await createSessionCallerForRouter(testRouter, testUser.id);

    await expect(
      caller.customLlmDataConsent.accept({ modelId: CONSENT_MODEL_ID, kiloUserId: 'another-user' })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(await consentRows(testUser.user_numeric_id)).toHaveLength(0);
  });
});
