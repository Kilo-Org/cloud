import { vi } from 'vitest';

import type * as Policy from '../src/local-session-sync-policy';

// The ordinary workerd suites have synthetic tenants and no PostgreSQL database.
// The policy HTTP suite replaces this default with mutable per-organization policies.
vi.mock('../src/local-session-sync-policy', async importOriginal => ({
  ...(await importOriginal<typeof Policy>()),
  readLocalSessionSyncPolicy: vi.fn(async () => 'allow'),
}));
