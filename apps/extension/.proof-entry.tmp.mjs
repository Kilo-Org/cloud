import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from '@playwright/test';

const extensionPath = resolve(import.meta.dirname, process.env['EXT_PATH'] ?? '.output/chrome-mv3');
const userDataDir = await mkdtemp(join(tmpdir(), 'kilo-entry-proof-'));
const blocked = [];
const sockets = [];
let userStatus = 401;

const context = await chromium.launchPersistentContext(userDataDir, {
  args: [
    `--disable-extensions-except=${extensionPath}`,
    `--load-extension=${extensionPath}`,
    '--disable-blink-features=AutomationControlled',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-sync',
    '--no-first-run',
  ],
  channel: 'chromium',
  headless: true,
  ignoreDefaultArgs: ['--enable-automation'],
});

context.on('websocket', socket => {
  sockets.push(socket.url());
  void socket.close();
});

await context.route('**/*', async route => {
  const url = route.request().url();
  if (url.startsWith('https://app.kilo.ai/api/user')) {
    await route.fulfill({
      body:
        userStatus === 200
          ? JSON.stringify({ google_user_email: 'proof@example.test' })
          : JSON.stringify({ error: 'unauthorized' }),
      contentType: 'application/json',
      status: userStatus,
    });
    return;
  }
  if (url.startsWith('https://app.kilo.ai/')) {
    await route.fulfill({ body: '{}', contentType: 'application/json', status: 200 });
    return;
  }
  if (
    url.startsWith('chrome-extension://') ||
    url.startsWith('data:') ||
    url.startsWith('blob:')
  ) {
    await route.continue();
    return;
  }
  blocked.push(url);
  await route.abort();
});

const [worker] = context.serviceWorkers();
const serviceWorker = worker ?? (await context.waitForEvent('serviceworker'));
const extensionId = new URL(serviceWorker.url()).host;

const page = await context.newPage();
await page.goto(`chrome-extension://${extensionId}/sidepanel.html`);
if (process.env['EXPECT'] === 'legacy') {
  await page.waitForTimeout(4_000);
  console.log('E2E_LOCAL_BODY=' + JSON.stringify(await page.locator('body').innerText()));
  await page.getByText('Sign in to continue', { exact: true }).waitFor({ timeout: 20_000 });
  console.log('E2E_LOCAL_HEADING=' + (await page.locator('h1').first().textContent()));
  console.log('EXTERNAL_REQUESTS_BLOCKED=' + JSON.stringify(blocked));
  console.log('WEBSOCKETS_CLOSED=' + JSON.stringify(sockets));
  await context.close();
  process.exit(0);
}
await page.getByText('Sign in to Kilo', { exact: true }).waitFor({ timeout: 20_000 });
console.log('RELEASE_DEFAULT_HEADING=' + (await page.locator('h1').first().textContent()));
console.log(
  'RELEASE_LEGACY_SIGNED_OUT_TEXTS=' + (await page.getByText('Sign in to continue').count())
);

await page.evaluate(async () => {
  await chrome.storage.local.set({
    kiloAuth: { token: 'proof-token', userEmail: 'proof@example.test' },
  });
});
userStatus = 200;
await page.reload();
await page.getByLabel('Settings').waitFor({ timeout: 20_000 });
console.log('BRIDGE_LEGACY_PANEL=Settings visible');

userStatus = 401;
await page.reload();
await page.getByText('Sign in to Kilo', { exact: true }).waitFor({ timeout: 20_000 });
console.log('BRIDGE_AFTER_END_HEADING=' + (await page.locator('h1').first().textContent()));

console.log('EXTERNAL_REQUESTS_BLOCKED=' + JSON.stringify(blocked));
console.log('WEBSOCKETS_CLOSED=' + JSON.stringify(sockets));
await context.close();
