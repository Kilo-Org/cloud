#!/usr/bin/env node
/** Posts one Slack message when any infra drift root is not clean or the drift job did not succeed. */
const STS = 'https://sts.kilo-sts.dev';
const COUNTS = /^import=\d+ create=\d+ update=\d+ delete=\d+ replace=\d+ forget=\d+ move=\d+$/;
const OPTIONS = 'label roots summary result webhook-env sts-workload sts-secret'.split(' ');
const webhookFailed = reason => new Error(`webhook_fetch_failed: ${reason}`);
function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i]?.slice(2);
    if (!OPTIONS.includes(key) || argv[i + 1] === undefined) {
      throw new Error(`Invalid argument: ${argv[i]}`);
    }
    o[key] = argv[i + 1];
  }
  const env = o['webhook-env'] || '';
  const workload = o['sts-workload'] || '';
  const secret = o['sts-secret'] || '';
  if (!/^[A-Za-z0-9_.-]{1,64}$/.test(o.label || '')) throw new Error('--label is required');
  if (Boolean(env) === Boolean(workload && secret) || Boolean(workload) !== Boolean(secret)) {
    throw new Error('Choose one webhook source');
  }
  if (env && !/^[A-Z][A-Z0-9_]*$/.test(env)) throw new Error('Invalid --webhook-env');
  if (workload && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(workload)) {
    throw new Error('Invalid --sts-workload');
  }
  if (secret && !/^[A-Z][A-Z0-9_]*$/.test(secret)) throw new Error('Invalid --sts-secret');
  return o;
}
function urlOf(raw, test, suffix = null, path = null) {
  try {
    const url = new URL(raw);
    if (url.username || url.password || (!test && url.port)) return null;
    if (url.protocol !== 'https:' && !(test && url.protocol === 'http:')) return null;
    if (suffix && !url.hostname.toLowerCase().endsWith(suffix)) return null;
    if (path && !url.pathname.startsWith(path)) return null;
    return url;
  } catch {
    return null;
  }
}
async function getJson(url, options = {}) {
  try {
    const init = { ...options, redirect: 'error', signal: AbortSignal.timeout(15000) };
    const res = await fetch(url, init);
    return { status: res.status, data: await res.json() };
  } catch {
    return { status: 0, data: null };
  }
}
async function postSlack(url, text) {
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
      signal: AbortSignal.timeout(15000),
    });
    await res.text().catch(() => {});
    if (!res.ok) throw new Error();
  } catch {
    throw new Error('slack_post_failed');
  }
}
async function stsWebhook(workload, secret, test) {
  const host = test ? null : '.actions.githubusercontent.com';
  const oidcUrl = urlOf(process.env.ACTIONS_ID_TOKEN_REQUEST_URL || '', test, host);
  const token = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN || '';
  if (!oidcUrl || !token) throw webhookFailed('oidc_env_missing');
  oidcUrl.searchParams.set('audience', STS);
  const oidc = await getJson(oidcUrl, { headers: { Authorization: `Bearer ${token}` } });
  if (oidc.status !== 200 || typeof oidc.data?.value !== 'string') {
    throw webhookFailed('oidc_request_failed');
  }
  const base = test ? urlOf(process.env.STS_URL || '', true) : urlOf(STS, false);
  if (!base) throw webhookFailed('sts_url_invalid');
  const sts = await getJson(new URL('/v1/bundle', base), {
    method: 'POST',
    headers: { Authorization: `Bearer ${oidc.data.value}`, 'Content-Type': 'application/json' },
    body: '{}',
  });
  const b = sts.status === 200 ? sts.data : null;
  const entry = b?.secrets?.[secret];
  const value = typeof entry?.value === 'string' ? entry.value : '';
  const ok =
    b?.status === 'ok' &&
    b.environment === 'production' &&
    b.workload === workload &&
    Array.isArray(b.missing) &&
    b.secrets &&
    !b.missing.includes(secret) &&
    Number.isInteger(entry?.version) &&
    urlOf(value, test, test ? null : 'hooks.slack.com', '/services/');
  if (!ok) throw webhookFailed('webhook_unprovisioned');
  return value;
}
function parseSummary(raw, roots) {
  const found = new Map();
  for (const line of String(raw || '').split(/\r?\n/)) {
    const m = /^(\S+) (clean|drift|unchecked) (\S.*)$/.exec(line.trim());
    if (!m || !roots.includes(m[1]) || found.has(m[1])) continue;
    const [, root, state, counts] = m;
    if (state === 'unchecked' ? counts !== '-' : !COUNTS.test(counts)) continue;
    found.set(root, { root, state, counts });
  }
  return roots.map(root => ({
    root,
    ...(found.get(root) || { state: 'unchecked', counts: 'missing result' }),
  }));
}
function runLink() {
  const server = (process.env.GITHUB_SERVER_URL || 'https://github.com').replace(/\/+$/, '');
  return `${server}/${process.env.GITHUB_REPOSITORY || ''}/actions/runs/${process.env.GITHUB_RUN_ID || ''}`;
}
async function main() {
  const o = parseArgs(process.argv.slice(2));
  const test = process.env.DRIFT_NOTIFY_TEST === '1' && process.env.GITHUB_ACTIONS !== 'true';
  const roots = String(o.roots || '')
    .trim()
    .split(/\s+/);
  if (!roots.length || !roots.every(r => /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/.test(r))) {
    throw new Error('Invalid --roots');
  }
  const result = o.result || 'unknown';
  if (!/^[a-z]+$/.test(result)) throw new Error('Invalid --result');
  const lines = parseSummary(o.summary, roots);
  const clean = lines.every(l => l.state === 'clean');
  if (result === 'success' && clean) return;
  const webhook = o['webhook-env']
    ? process.env[o['webhook-env']] || ''
    : await stsWebhook(o['sts-workload'], o['sts-secret'], test);
  if (o['webhook-env'] && !urlOf(webhook, test, test ? null : 'hooks.slack.com', '/services/')) {
    throw webhookFailed('webhook_unprovisioned');
  }
  const text = [
    `bot: ${o.label} infra drift`,
    `run: ${runLink()}`,
    ...lines.map(l => `${l.root}: ${l.state} (${l.counts})`),
    ...(result !== 'success' && clean ? [`job: ${result}`] : []),
  ].join('\n');
  await postSlack(webhook, text);
}
main().catch(e => {
  process.stderr.write(`::error::${e instanceof Error ? e.message : 'notify_failed'}\n`);
  process.exitCode = 1;
});
