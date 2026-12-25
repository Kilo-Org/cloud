#!/usr/bin/env node
/** Posts one Slack message when any infra drift root is not clean or the drift job did not succeed. */
const COUNTS = /^import=\d+ create=\d+ update=\d+ delete=\d+ replace=\d+ forget=\d+ move=\d+$/;
const OPTIONS = 'label roots summary result webhook-env'.split(' ');

function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i]?.slice(2);
    if (!OPTIONS.includes(key) || argv[i + 1] === undefined) {
      throw new Error(`Invalid argument: ${argv[i]}`);
    }
    o[key] = argv[i + 1];
  }
  if (!/^[A-Za-z0-9_.-]{1,64}$/.test(o.label || '')) throw new Error('--label is required');
  if (!/^[A-Z][A-Z0-9_]*$/.test(o['webhook-env'] || '')) throw new Error('Invalid --webhook-env');
  return o;
}

function webhookUrl(raw, test) {
  try {
    const url = new URL(raw);
    if (url.username || url.password || (!test && url.port)) return null;
    if (test) return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
    if (url.protocol !== 'https:') return null;
    if (!url.hostname.toLowerCase().endsWith('hooks.slack.com')) return null;
    if (!url.pathname.startsWith('/services/')) return null;
    return url.href;
  } catch {
    return null;
  }
}

async function postSlack(url, text) {
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    });
    await res.body?.cancel().catch(() => {});
    if (!res.ok) throw new Error();
  } catch {
    throw new Error('slack_post_failed');
  }
}

function validCounts(state, counts) {
  if (state === 'unchecked') return counts === '-';
  if (!COUNTS.test(counts)) return false;
  const total = counts.split(/\s+/).reduce((sum, pair) => sum + Number(pair.split('=')[1]), 0);
  return state === 'clean' ? total === 0 : total > 0;
}

function parseSummary(raw, roots) {
  const found = new Map();
  for (const line of String(raw || '').split(/\r?\n/)) {
    const m = /^(\S+) (clean|drift|unchecked) (\S.*)$/.exec(line.trim());
    if (!m || !roots.includes(m[1]) || found.has(m[1])) continue;
    const [, root, state, counts] = m;
    if (!validCounts(state, counts)) continue;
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
  const webhook = webhookUrl(process.env[o['webhook-env']] || '', test);
  if (!webhook) throw new Error('webhook_unprovisioned');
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
