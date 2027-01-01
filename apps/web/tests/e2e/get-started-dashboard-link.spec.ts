import { test, expect } from '@chromatic-com/playwright';
import { createE2eUser, signInAs } from '../uts/session';

function isSignedInDestination(url: URL) {
  return url.pathname === '/profile' || url.pathname.startsWith('/organizations/');
}

test.describe('/get-started auth-aware router', () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  test('redirects signed-out users to the landing install page', async ({ request }) => {
    const response = await request.get('/get-started', { maxRedirects: 0 });

    expect([307, 308]).toContain(response.status());
    const location = response.headers().location;
    if (!location) throw new Error('Expected /get-started to return a redirect location');

    expect(new URL(location, 'http://localhost').pathname).toBe('/install');
  });

  test('keeps signed-in users in the app', async ({ page }) => {
    await signInAs(page.context(), await createE2eUser('test-get-started'));
    await page.goto('/get-started');
    await page.waitForURL(url => isSignedInDestination(url), {
      timeout: 15000,
      waitUntil: 'networkidle',
    });

    expect(isSignedInDestination(new URL(page.url()))).toBe(true);
  });
});
