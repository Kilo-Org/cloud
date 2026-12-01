/*
 * Temporary proof (not committed): runs inside a no-default-route network namespace. The opt-in
 * UTS arm in real Chromium and real Firefox, a local UTS mint + feed Worker on loopback, and the
 * JWT-verifying stand-in profile reader that is started separately.
 */
import { spawn, execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from '@playwright/test';
import { Builder } from 'selenium-webdriver';
import firefox from 'selenium-webdriver/firefox.js';

const CHROME_BUILD = process.argv[2];
const FIREFOX_ZIP = process.argv[3];
const FIREFOX_BIN = process.argv[4];
const ENV_FILE = process.argv[5];
const UTS_DIR = process.argv[6];
const FEED_DIR = process.argv[7];

const { urls } = JSON.parse(readFileSync(ENV_FILE, 'utf8'));
const adminUrl = urls.app.replace(/^postgres:\/\/[^@]*@/u, 'postgres://uts_admin:uts-local-admin@');
const sql = query => {
  const lines = execFileSync('psql', [adminUrl, '-tA', '-c', `SET ROLE uts_owner; ${query}`])
    .toString()
    .trim()
    .split('\n');
  return lines[lines.length - 1] ?? '';
};
const results = {};
const log = (step, detail) => console.log(`${step.padEnd(22)} ${JSON.stringify(detail)}`);

const workers = [];
function start(cwd, args, env = {}) {
  const child = spawn('./node_modules/.bin/wrangler', args, {
    cwd,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_IDENTITY_STORE: urls.app,
      CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_IDENTITY_STORE_PAT: urls.pat,
      CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_IDENTITY_STORE_REPLICA: urls.reader,
      WRANGLER_REGISTRY_PATH: join(tmpdir(), 'wr-registry'),
      XDG_CONFIG_HOME: join(tmpdir(), 'wr-xdg'),
      WRANGLER_SEND_METRICS: 'false',
      ...env,
    },
  });
  child.log = '';
  workers.push(child);
  child.stdout?.on('data', chunk => (child.log += chunk.toString()));
  child.stderr?.on('data', chunk => (child.log += chunk.toString()));
  return child;
}
async function ready(url, child, label) {
  for (let attempt = 0; attempt < 180; attempt += 1) {
    try {
      if ((await fetch(url)).status === 200) return;
    } catch {}
    await new Promise(r => setTimeout(r, 1000));
  }
  throw new Error(`${label} did not answer\n${child.log.slice(-2000)}`);
}

let browser;
let driver;
try {
  browser = await chromium.launchPersistentContext(
    await mkdtemp(join(tmpdir(), 'kilo-fence-chrome-')),
    {
      args: [`--disable-extensions-except=${CHROME_BUILD}`, `--load-extension=${CHROME_BUILD}`],
      channel: 'chromium',
      headless: false,
    }
  );
  const [existing] = browser.serviceWorkers();
  const worker = existing ?? (await browser.waitForEvent('serviceworker', { timeout: 60_000 }));
  const chromeId = new URL(worker.url()).host;
  const panel = await browser.newPage();
  await panel.goto(`chrome-extension://${chromeId}/sidepanel.html`);
  const chromeRedirect = await panel.evaluate(() => chrome.identity.getRedirectURL('kilo-account'));

  const options = new firefox.Options().setBinary(FIREFOX_BIN);
  options.addArguments('-headless');
  options.setPreference('xpinstall.signatures.required', false);
  driver = await new Builder()
    .forBrowser('firefox')
    .setFirefoxOptions(options)
    .setFirefoxService(new firefox.ServiceBuilder().addArguments('--allow-system-access'))
    .build();
  await driver.installAddon(FIREFOX_ZIP, true);
  await driver.get('about:debugging#/runtime/this-firefox');
  let manifestUrl;
  for (let attempt = 0; attempt < 60 && manifestUrl === undefined; attempt += 1) {
    const body = String(await driver.executeScript('return document.body.innerText'));
    manifestUrl = /Manifest URL\s+(moz-extension:\/\/\S+\/manifest\.json)/u.exec(body)?.[1];
    if (manifestUrl === undefined) await new Promise(r => setTimeout(r, 500));
  }
  if (manifestUrl === undefined) throw new Error('the Firefox add-on did not load');
  await driver.switchTo().newWindow('tab');
  await driver.get(manifestUrl.replace('/manifest.json', '/sidepanel.html'));
  const firefoxRedirect = await driver.executeScript(
    "return browser.identity.getRedirectURL('kilo-account')"
  );
  log('identities', { chromeId, chromeRedirect, firefoxRedirect });

  const feed = start(FEED_DIR, ['dev', '--env', 'local', '--port', '8801', '--inspector-port', '8802', '--persist-to', join(tmpdir(), 'uts-proof-state')]);
  await ready('http://localhost:8801/.well-known/jwks.json', feed, 'feed');
  const mint = start(
    UTS_DIR,
    ['dev', '-c', 'wrangler.dev.jsonc', '--port', '8800', '--inspector-port', '8803', '--persist-to', join(tmpdir(), 'uts-proof-state'), '--var', `UTS_EXTENSION_REDIRECT_URIS:${chromeRedirect},${firefoxRedirect}`]
  );
  await ready('http://localhost:8800/.well-known/oauth-authorization-server', mint, 'mint');
  log('workers', { feed: 8801, mint: 8800, jwks: true });

  await panel.getByRole('button', { name: 'Sign in' }).click();
  await panel.getByText('Signed in to Kilo').waitFor({ timeout: 90_000 });
  results.chromiumSignIn = true;

  await driver.findElement({ xpath: "//button[normalize-space()='Sign in']" }).click();
  let signedIn = false;
  for (let attempt = 0; attempt < 180 && !signedIn; attempt += 1) {
    const body = String(await driver.executeScript('return document.body.innerText'));
    signedIn = body.includes('Signed in to Kilo');
    if (!signedIn) await new Promise(r => setTimeout(r, 500));
  }
  if (!signedIn) {
    const body = String(await driver.executeScript('return document.body.innerText'));
    throw new Error(`Firefox did not sign in: ${body.slice(0, 300)}`);
  }
  results.firefoxSignIn = true;
  results.activeGrantsAfterSignIn = Number(
    sql('SELECT count(*) FROM uts.refresh_grants WHERE revoked_at IS NULL')
  );

  await panel.getByRole('button', { name: 'Sign out' }).click();
  await panel.getByText('Sign in to Kilo').waitFor({ timeout: 30_000 });
  results.chromiumSignOut = true;

  await driver.findElement({ xpath: "//button[normalize-space()='Sign out']" }).click();
  let signedOut = false;
  for (let attempt = 0; attempt < 60 && !signedOut; attempt += 1) {
    const body = String(await driver.executeScript('return document.body.innerText'));
    signedOut = body.includes('Sign in to Kilo');
    if (!signedOut) await new Promise(r => setTimeout(r, 500));
  }
  if (!signedOut) throw new Error('Firefox did not sign out');
  results.firefoxSignOut = true;
  results.activeGrantsAfterSignOut = Number(
    sql('SELECT count(*) FROM uts.refresh_grants WHERE revoked_at IS NULL')
  );
  results.revokedGrants = Number(sql('SELECT count(*) FROM uts.refresh_grants WHERE revoked_at IS NOT NULL'));
} finally {
  try {
    await driver?.quit();
  } catch {}
  try {
    await browser?.close();
  } catch {}
  for (const child of workers) {
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch {}
  }
  await new Promise(r => setTimeout(r, 1500));
}
console.log(JSON.stringify({ result: 'fence-proof', ...results }, null, 2));
