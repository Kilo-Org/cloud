#!/usr/bin/env node
/** Read-only Cloudflare inventory vs the saved plan and self-serve requests.
 * Output is fixed type/state/count lines only; --names (local, own login) also prints undeclared
 * names. Unreadable, denied, incomplete or malformed input is unchecked, never clean. */
import { existsSync, readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { collectDeclaredNames } from './check-self-serve-diff.mjs';
// [key, plan type, api suffix, id field, name field]; r2 is listed separately (jurisdiction).
const TYPES = [
  ['d1', 'cloudflare_d1_database', 'd1/database', 'uuid', 'name'],
  ['kv', 'cloudflare_workers_kv_namespace', 'storage/kv/namespaces', 'id', 'title'],
  ['queues', 'cloudflare_queue', 'queues', 'queue_id', 'queue_name'],
  ['hyperdrive', 'cloudflare_hyperdrive_config', 'hyperdrive/configs', 'id', 'name'],
];
const KEYS = [...TYPES.map(t => t[0]), 'r2'];
const JURISDICTIONS = ['default', 'eu', 'us']; // fedramp/fedramp-high refuse this token (README).
const RETENTION = [
  ['webhook-events', 'default', 2592000], // 30 days
  ['ai-gateway-provider-metadata', 'default', 31104000], // 360 days
];
const isObj = v => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isStr = v => typeof v === 'string' && v.length > 0;
const isInt = v => Number.isInteger(v) && v >= 0;
const pause = n => new Promise(r => setTimeout(r, 100 * 2 ** n));
class InvError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}
const need = (c, code = 'malformed_response') => {
  if (!c) throw new InvError(code);
};
const codeOf = e => (e instanceof InvError ? e.code : 'malformed_response');
const BASE = 'https://api.cloudflare.com/client/v4';
let TOKEN = '';
function readJson(path, missing, malformed) {
  if (!existsSync(path)) throw new InvError(missing);
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new InvError(malformed);
  }
}
const OPTS = Object.fromEntries(['plan', 'self-serve'].map(k => [k, { type: 'string' }]));
OPTS.names = { type: 'boolean' };
function args(argv) {
  try {
    return parseArgs({ args: argv, strict: true, options: OPTS }).values;
  } catch {
    throw new InvError('usage');
  }
}
function walk(mod, ids, account) {
  need(isObj(mod) && Array.isArray(mod.resources ?? []), 'malformed_plan');
  need(Array.isArray(mod.child_modules ?? []), 'malformed_plan');
  for (const r of mod.resources ?? []) {
    if (!isObj(r) || typeof r.type !== 'string') continue;
    const v = isObj(r.values) ? r.values : {};
    if (!account.value && isStr(v.account_id)) account.value = v.account_id;
    if (r.type === 'cloudflare_r2_bucket') {
      need(isStr(v.name) && isStr(v.jurisdiction ?? 'default'), 'malformed_plan');
      ids.get('r2').add(`${v.jurisdiction ?? 'default'}:${v.name}`);
      continue;
    }
    const t = TYPES.find(x => x[1] === r.type);
    if (t && isStr(v.id)) ids.get(t[0]).add(v.id.split('/').pop());
  }
  for (const c of mod.child_modules ?? []) walk(c, ids, account);
}
const delParts = rules =>
  rules
    .filter(r => r?.enabled === true && r?.deleteObjectsTransition)
    .map(r => ({ p: r.conditions?.prefix, c: r.deleteObjectsTransition?.condition }));
const isEarly = (parts, maxAge) =>
  parts.some(
    p =>
      !isObj(p.c) ||
      p.c.type === 'Date' ||
      (p.c.type === 'Age' && (!isInt(p.c.maxAge) || p.c.maxAge < maxAge))
  );
function loadPlan(path) {
  const plan = readJson(path, 'missing_plan', 'malformed_plan');
  const root = isObj(plan) ? plan.prior_state?.values?.root_module : null;
  need(isObj(root), 'malformed_plan');
  const ids = new Map(KEYS.map(k => [k, new Set()])),
    account = { value: null };
  walk(root, ids, account);
  return { ids, account: account.value };
}
function loadSelfServe(path) {
  const requested = new Map(KEYS.map(k => [k, new Set()]));
  if (!path) return requested;
  const ss = readJson(path, 'malformed_self_serve', 'malformed_self_serve');
  need(isObj(ss), 'malformed_self_serve');
  const objOf = v => {
    if (v === undefined) return {};
    need(isObj(v), 'malformed_self_serve');
    return v;
  };
  Object.keys(objOf(ss.d1_databases)).forEach(n => requested.get('d1').add(n));
  Object.keys(objOf(ss.queues)).forEach(n => requested.get('queues').add(n));
  Object.entries(objOf(ss.r2_buckets)).forEach(([n, e]) => {
    need(isObj(e), 'malformed_self_serve');
    requested.get('r2').add(`${isStr(e.jurisdiction) ? e.jurisdiction : 'default'}:${n}`);
  });
  if (ss.kv_namespaces !== undefined) {
    need(Array.isArray(ss.kv_namespaces) && ss.kv_namespaces.every(isStr), 'malformed_self_serve');
    ss.kv_namespaces.forEach(n => requested.get('kv').add(n));
  }
  return requested;
}
async function fetchResult(path, headers = {}, allow404 = false, attempt = 0) {
  let res;
  try {
    res = await fetch(BASE + path, {
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
      headers: { Authorization: `Bearer ${TOKEN}`, ...headers },
    });
  } catch {
    res = null;
  }
  if (!res?.ok) await res?.body?.cancel().catch(() => {});
  if (res && (res.status === 401 || res.status === 403)) throw new InvError('denied');
  if (allow404 && res?.status === 404) return null;
  const retryable = !res || res.status === 429 || res.status >= 500;
  if (retryable && attempt < 2) {
    await pause(attempt);
    return fetchResult(path, headers, allow404, attempt + 1);
  }
  need(res, 'network');
  need(res.ok, `http_${res.status}`);
  let body;
  try {
    body = await res.json();
  } catch {
    need(false);
  }
  need(isObj(body) && body.success === true && body.result !== undefined);
  return body;
}
async function listItems([key, , suffix, idField, nameField], a) {
  const isR2 = key === 'r2',
    items = [],
    seen = new Set();
  const add = (id, name) => {
    need(isStr(id) && isStr(name) && !seen.has(id));
    seen.add(id);
    items.push({ id, name });
  };
  for (const jur of isR2 ? JURISDICTIONS : [null]) {
    const before = items.length;
    let next = isR2 ? '' : 1,
      total = 0;
    for (let n = 0; next !== null; n++) {
      need(n <= 10000);
      const query = isR2
        ? `r2/buckets?per_page=100${next && `&cursor=${encodeURIComponent(next)}`}`
        : `${suffix}?page=${next}&per_page=100`;
      const headers = isR2 ? { 'cf-r2-jurisdiction': jur } : {};
      const body = await fetchResult(`/accounts/${a}/${query}`, headers);
      const found = isR2 ? body.result?.buckets : body.result;
      need(Array.isArray(found) && isInt(body.result_info?.total_count));
      total = body.result_info.total_count;
      for (const x of found)
        if (isR2) add(`${jur}:${x?.name}`, x?.name);
        else add(x?.[idField], x?.[nameField]);
      if (isR2) {
        const cursor = isStr(body.result_info.cursor) ? body.result_info.cursor : null;
        need(cursor === null || cursor !== next);
        next = cursor;
      } else next = found.length && items.length < total ? next + 1 : null;
    }
    need(items.length - before === total); // a cut list must never look complete
  }
  return items;
}
async function checkType(type, ctx) {
  const key = type[0];
  try {
    if (key === 'r2-retention') {
      let mismatches = 0;
      for (const [bucket, jur, maxAge] of RETENTION) {
        const p = `/accounts/${ctx.account}/r2/buckets/${encodeURIComponent(bucket)}/lifecycle`;
        const body = await fetchResult(p, { 'cf-r2-jurisdiction': jur }, true);
        if (body === null) {
          mismatches++;
          continue;
        }
        need(Array.isArray(body.result?.rules));
        const parts = delParts(body.result.rules);
        const exact = parts.some(p => p.p === '' && p.c?.type === 'Age' && p.c.maxAge === maxAge);
        if (isEarly(parts, maxAge) || !exact) mismatches++;
      }
      return { key, state: mismatches ? 'drift' : 'clean', detail: `mismatches=${mismatches}` };
    }
    const live = await listItems(type, ctx.account);
    const liveIds = new Set(live.map(i => i.id));
    need([...ctx.ids.get(key)].every(id => liveIds.has(id))); // declared must be visible live
    const undeclared = live.filter(
      item =>
        !ctx.ids.get(key).has(item.id) &&
        !ctx.requested.get(key).has(key === 'r2' ? item.id : item.name)
    );
    ctx.names.push(...undeclared.map(i => ({ key, ...i })));
    return {
      key,
      state: undeclared.length ? 'drift' : 'clean',
      detail: `undeclared=${undeclared.length}`,
    };
  } catch (e) {
    return { key, state: 'unchecked', detail: `error=${codeOf(e)}` };
  }
}
async function main() {
  const o = args(process.argv.slice(2));
  TOKEN = process.env.CLOUDFLARE_API_TOKEN || '';
  let ids = new Map(KEYS.map(k => [k, new Set()])),
    requested = null,
    account = null,
    globalCode = null;
  try {
    need(TOKEN, 'missing_token');
    if (o.plan) ({ ids, account } = loadPlan(o.plan));
    else if (!o.names) throw new InvError('missing_plan');
    requested = loadSelfServe(o['self-serve']);
  } catch (e) {
    globalCode = codeOf(e);
  }
  account = process.env.CLOUDFLARE_ACCOUNT_ID || account;
  if (!globalCode && !account) globalCode = 'missing_account';
  const ctx = { account, ids, requested, names: [] };
  const unchecked = key => ({ key, state: 'unchecked', detail: `error=${globalCode}` });
  const all = [...KEYS, 'r2-retention'];
  const results = globalCode
    ? all.map(unchecked)
    : await Promise.all([...TYPES, ['r2'], ['r2-retention']].map(t => checkType(t, ctx)));
  for (const r of results) process.stdout.write(`inventory ${r.key} ${r.state} ${r.detail}\n`);
  if (o.names) {
    const drop = o.plan
      ? null
      : collectDeclaredNames(fileURLToPath(new URL('../', import.meta.url)));
    for (const u of ctx.names)
      if (!drop?.has(u.name)) process.stdout.write(`undeclared ${u.key} ${u.name} ${u.id}\n`);
  }
  if (results.some(r => r.state === 'unchecked')) process.exitCode = 1;
  else if (results.some(r => r.state === 'drift')) process.exitCode = 2;
}
main().catch(e => {
  for (const k of [...KEYS, 'r2-retention'])
    process.stdout.write(`inventory ${k} unchecked error=${codeOf(e)}\n`);
  process.exitCode = 1;
});
