import 'server-only';
import { z } from 'zod';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';

const key = z.string().regex(/\S/);
const keyring = z.strictObject({ active: key, previous: key.optional() });

export type BrowserCohortKeyring = z.infer<typeof keyring>;

export async function readBrowserCohortKeyring(): Promise<BrowserCohortKeyring> {
  const raw = await readServerSecret('UTS_BROWSER_COHORT_KEY');
  if (raw.trimStart().startsWith('{')) {
    return keyring.parse(JSON.parse(raw));
  }
  return { active: key.parse(raw) };
}
