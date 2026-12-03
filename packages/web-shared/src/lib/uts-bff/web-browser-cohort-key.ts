import 'server-only';
import { z } from 'zod';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';

const key = z.string().regex(/\S/);
const keyring = z.strictObject({ active: key, previous: key.optional() });

export async function readBrowserCohortKeyring(): Promise<z.infer<typeof keyring>> {
  const raw = await readServerSecret('UTS_BROWSER_COHORT_KEY');
  if (raw.trimStart().startsWith('{')) {
    return keyring.parse(JSON.parse(raw));
  }
  return { active: key.parse(raw) };
}
