import assert from 'node:assert/strict';
import { test } from 'node:test';

import { identityRolePasswords } from './paths.js';

void test('identityRolePasswords falls back to defaults when env vars are omitted', () => {
  assert.deepEqual(identityRolePasswords({}), {
    app: 'uts-local-app',
    pat: 'uts-local-pat',
    reader: 'uts-local-reader',
    import: 'uts-local-import',
  });
});

void test('identityRolePasswords falls back to defaults for empty-string env vars', () => {
  assert.deepEqual(
    identityRolePasswords({
      UTS_PG_APP_A_PASSWORD: '',
      UTS_PG_PAT_A_PASSWORD: '',
      UTS_PG_READER_A_PASSWORD: '',
      UTS_PG_IMPORT_PASSWORD: '',
    }),
    {
      app: 'uts-local-app',
      pat: 'uts-local-pat',
      reader: 'uts-local-reader',
      import: 'uts-local-import',
    }
  );
});

void test('identityRolePasswords handles a mix of empty and non-empty env vars', () => {
  assert.deepEqual(
    identityRolePasswords({
      UTS_PG_APP_A_PASSWORD: '',
      UTS_PG_PAT_A_PASSWORD: 'custom-pat',
      UTS_PG_READER_A_PASSWORD: '',
      UTS_PG_IMPORT_PASSWORD: 'custom-import',
    }),
    {
      app: 'uts-local-app',
      pat: 'custom-pat',
      reader: 'uts-local-reader',
      import: 'custom-import',
    }
  );
});

void test('identityRolePasswords preserves non-empty env values verbatim', () => {
  assert.deepEqual(
    identityRolePasswords({
      UTS_PG_APP_A_PASSWORD: 'custom-app',
      UTS_PG_PAT_A_PASSWORD: 'custom-pat',
      UTS_PG_READER_A_PASSWORD: 'custom-reader',
      UTS_PG_IMPORT_PASSWORD: 'custom-import',
    }),
    {
      app: 'custom-app',
      pat: 'custom-pat',
      reader: 'custom-reader',
      import: 'custom-import',
    }
  );
});
