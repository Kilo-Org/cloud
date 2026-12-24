import { afterAll, afterEach, beforeAll, describe, expect, test } from '@jest/globals';
import { custom_llm2 } from '@kilocode/db/schema';
import type { CustomLlmDefinition } from '@kilocode/db/schema-types';
import { captureException } from '@sentry/nextjs';
import { sql } from 'drizzle-orm';
import {
  fetchCustomLlmsFromDatabase,
  findCustomLlm,
  findPartnerCustomLlm,
  getCustomLlmsById,
  getPublicCustomLlmInferenceProviders,
  isCustomLlm,
  parseCustomLlmRows,
  requireCustomLlmsById,
  resetCustomLlmCacheForTest,
} from '@kilocode/web-shared/lib/ai-gateway/custom-llm/custom-llm-catalog';
import { db, readDb } from '@kilocode/web-shared/lib/drizzle';
import {
  customLlmDefinition,
  deleteCustomLlmForTest,
  insertCustomLlmForTest,
  partnerCustomLlmDefinition,
  publicCustomLlmDefinition,
} from '@kilocode/web-shared/tests/helpers/custom-llm.helper';

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));

const mockedCaptureException = jest.mocked(captureException);

describe('custom LLM catalog', () => {
  beforeAll(async () => {
    await insertCustomLlmForTest('Acme/Public-Model', publicCustomLlmDefinition(['acme']));
    await insertCustomLlmForTest('acme/private-model');
    await insertCustomLlmForTest('Acme/Partner-Model', partnerCustomLlmDefinition('acme'));
  });

  afterAll(async () => {
    await deleteCustomLlmForTest('Acme/Public-Model');
    await deleteCustomLlmForTest('acme/private-model');
    await deleteCustomLlmForTest('Acme/Partner-Model');
  });

  afterEach(() => {
    jest.restoreAllMocks();
    resetCustomLlmCacheForTest();
  });

  test('finds custom LLMs by id regardless of case', async () => {
    await expect(findCustomLlm('acme/public-model')).resolves.toMatchObject({
      public_id: 'Acme/Public-Model',
    });
    await expect(isCustomLlm('ACME/PRIVATE-MODEL')).resolves.toBe(true);
    await expect(isCustomLlm('kilo-internal/unknown')).resolves.toBe(false);
  });

  test('picks up new rows only after the cache expires', async () => {
    const now = Date.now();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
    await expect(isCustomLlm('acme/late-model')).resolves.toBe(false);
    await db
      .insert(custom_llm2)
      .values({ public_id: 'acme/late-model', definition: customLlmDefinition() });
    try {
      clock.mockReturnValue(now + 59_999);
      await expect(isCustomLlm('acme/late-model')).resolves.toBe(false);

      clock.mockReturnValue(now + 60_000);
      await expect(isCustomLlm('acme/late-model')).resolves.toBe(true);
    } finally {
      await deleteCustomLlmForTest('acme/late-model');
    }
  });

  test('does not let an in-flight read from before a reset populate the cache', async () => {
    const rows = await readDb.select().from(custom_llm2);
    let resolveSelect!: (value: typeof rows) => void;
    const pending = new Promise<typeof rows>(resolve => {
      resolveSelect = resolve;
    });
    const select = jest
      .spyOn(readDb, 'select')
      .mockImplementationOnce(
        () => ({ from: () => pending }) as unknown as ReturnType<typeof readDb.select>
      );

    const staleRead = getCustomLlmsById();
    expect(select).toHaveBeenCalledTimes(1);
    resetCustomLlmCacheForTest();
    resolveSelect(rows);
    await expect(staleRead).resolves.toBeInstanceOf(Map);

    await expect(isCustomLlm('acme/public-model')).resolves.toBe(true);
    expect(select).toHaveBeenCalledTimes(2);
  });

  test('waits before retrying after a failed read', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const now = Date.now();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
    const select = jest.spyOn(readDb, 'select').mockImplementationOnce(() => {
      throw new Error('database unavailable');
    });

    await expect(isCustomLlm('acme/public-model')).resolves.toBe(false);
    await expect(requireCustomLlmsById()).rejects.toThrow('custom LLM catalog could not be read');
    expect(select).toHaveBeenCalledTimes(1);

    clock.mockReturnValue(now + 5_000);
    await expect(isCustomLlm('acme/public-model')).resolves.toBe(true);
    expect(select).toHaveBeenCalledTimes(2);
  });

  test('pins only public custom LLMs to their declared providers', async () => {
    await expect(getPublicCustomLlmInferenceProviders('acme/public-model')).resolves.toEqual(
      new Set(['acme'])
    );
    await expect(getPublicCustomLlmInferenceProviders('acme/private-model')).resolves.toBeNull();
    await expect(getPublicCustomLlmInferenceProviders('openai/gpt-4o')).resolves.toBeNull();
  });

  test('reports a malformed row as an error and keeps serving the valid rows', async () => {
    const errorLog = jest.spyOn(console, 'error').mockImplementation(() => {});
    mockedCaptureException.mockClear();
    await insertCustomLlmForTest('acme/malformed-model', {
      internal_id: 'upstream-model',
    } as unknown as CustomLlmDefinition);
    try {
      await expect(isCustomLlm('acme/public-model')).resolves.toBe(true);
      await expect(findCustomLlm('acme/malformed-model')).resolves.toBeNull();
      expect(errorLog).toHaveBeenCalledWith(
        'Failed to parse custom llm definition',
        'acme/malformed-model',
        expect.anything()
      );
      expect(mockedCaptureException).toHaveBeenCalledTimes(1);
      expect(mockedCaptureException).toHaveBeenCalledWith(expect.anything(), {
        tags: { source: 'custom_llm_catalog' },
        extra: { public_id: 'acme/malformed-model' },
      });

      // The catalog refreshes every minute, so the same row parses again and logs
      // again; Sentry receives it once for the row until the report window passes.
      resetCustomLlmCacheForTest();
      await expect(findCustomLlm('acme/malformed-model')).resolves.toBeNull();
      expect(errorLog).toHaveBeenCalledTimes(2);
      expect(mockedCaptureException).toHaveBeenCalledTimes(1);
    } finally {
      await deleteCustomLlmForTest('acme/malformed-model');
    }
  });

  test('reports a JSON null definition and keeps serving the valid rows', async () => {
    const errorLog = jest.spyOn(console, 'error').mockImplementation(() => {});
    await db
      .insert(custom_llm2)
      .values({ public_id: 'acme/null-definition', definition: sql`'null'::jsonb` });
    try {
      await expect(isCustomLlm('acme/public-model')).resolves.toBe(true);
      await expect(requireCustomLlmsById()).resolves.toBeDefined();
      expect(errorLog).toHaveBeenCalledWith(
        'Failed to parse custom llm definition',
        'acme/null-definition',
        expect.anything()
      );
    } finally {
      await deleteCustomLlmForTest('acme/null-definition');
    }
  });

  test('skips disabled custom LLMs and partners', async () => {
    await db.insert(custom_llm2).values([
      {
        public_id: 'acme/disabled-model',
        definition: customLlmDefinition({ is_enabled: false }),
      },
      {
        public_id: 'acme/disabled-partner',
        definition: partnerCustomLlmDefinition('acme', { is_enabled: false }),
      },
    ]);
    try {
      await expect(findCustomLlm('acme/disabled-model')).resolves.toBeNull();
      await expect(findPartnerCustomLlm('acme/disabled-partner')).resolves.toBeNull();
      const fetchedIds = (await fetchCustomLlmsFromDatabase()).map(
        customLlm => customLlm.public_id
      );
      expect(fetchedIds).not.toContain('acme/disabled-model');
      expect(fetchedIds).not.toContain('acme/disabled-partner');
      await expect(isCustomLlm('acme/private-model')).resolves.toBe(true);
    } finally {
      await deleteCustomLlmForTest('acme/disabled-model');
      await deleteCustomLlmForTest('acme/disabled-partner');
    }
  });

  describe('partners', () => {
    test('finds a partner by id regardless of case', async () => {
      await expect(findPartnerCustomLlm('acme/partner-model')).resolves.toMatchObject({
        public_id: 'Acme/Partner-Model',
        definition: { partner: { inference_provider: 'acme' } },
      });
      await expect(findPartnerCustomLlm(' ACME/PARTNER-MODEL ')).resolves.toMatchObject({
        public_id: 'Acme/Partner-Model',
      });
    });

    test('does not return custom LLMs that own their id as partners', async () => {
      await expect(findPartnerCustomLlm('acme/public-model')).resolves.toBeNull();
      await expect(findPartnerCustomLlm('acme/private-model')).resolves.toBeNull();
      await expect(findPartnerCustomLlm('openai/gpt-4o')).resolves.toBeNull();
    });

    test('does not treat a partner as a custom LLM that owns its id', async () => {
      await expect(findCustomLlm('acme/partner-model')).resolves.toBeNull();
      await expect(isCustomLlm('acme/partner-model')).resolves.toBe(false);
      expect((await getCustomLlmsById()).has('acme/partner-model')).toBe(false);
      expect((await requireCustomLlmsById()).has('acme/partner-model')).toBe(false);
      await expect(getPublicCustomLlmInferenceProviders('acme/partner-model')).resolves.toBeNull();
    });

    test('keeps partners out of the parsed rows but includes them in the database fetch', async () => {
      const rows = await readDb.select().from(custom_llm2);
      expect(rows.map(row => row.public_id)).toContain('Acme/Partner-Model');

      expect(parseCustomLlmRows(rows).map(customLlm => customLlm.public_id)).toEqual(
        expect.not.arrayContaining(['Acme/Partner-Model'])
      );
      expect(parseCustomLlmRows(rows).map(customLlm => customLlm.public_id)).toEqual(
        expect.arrayContaining(['Acme/Public-Model', 'acme/private-model'])
      );
      const fetched = await fetchCustomLlmsFromDatabase();
      expect(fetched.map(customLlm => customLlm.public_id)).toEqual(
        expect.arrayContaining(['Acme/Partner-Model', 'Acme/Public-Model'])
      );
    });

    test('drops a partner row without pricing as malformed', async () => {
      jest.spyOn(console, 'error').mockImplementation(() => {});
      await insertCustomLlmForTest(
        'acme/unpriced-partner',
        partnerCustomLlmDefinition('acme', { pricing: undefined })
      );
      try {
        await expect(findPartnerCustomLlm('acme/unpriced-partner')).resolves.toBeNull();
        await expect(findCustomLlm('acme/unpriced-partner')).resolves.toBeNull();
      } finally {
        await deleteCustomLlmForTest('acme/unpriced-partner');
      }
    });
  });
});
