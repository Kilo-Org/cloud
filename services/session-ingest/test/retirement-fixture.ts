import { vi } from 'vitest';
import type * as SessionRetirement from '../src/services/session-creation-fence';

vi.mock('../src/services/session-creation-fence', async importOriginal => ({
  ...(await importOriginal<typeof SessionRetirement>()),
  readCommittedSessionRetirement: vi.fn(async () => false),
}));
