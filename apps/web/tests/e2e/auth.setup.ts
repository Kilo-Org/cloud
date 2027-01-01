import { expect, test as setup } from '@chromatic-com/playwright';
import { createE2eUser, signInAs } from '../uts/session';

/** Saves the browser session the other specs start from: a new account signed in through UTS. */
setup('authenticate', async ({ page }) => {
  await signInAs(page.context(), await createE2eUser('test-e2e'));
  const session = await page.request.get('/api/auth/uts/session');
  expect(await session.json()).toMatchObject({ status: 'signed_in', family: 'uts' });
  await page.context().storageState({ path: 'playwright/.auth/state.json' });
});
