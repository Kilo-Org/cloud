#!/usr/bin/env node
/** Read-only Cloudflare inventory vs the saved plan, self-serve requests and hashed exceptions.
 * Output is fixed type/state/count lines only; --names (local, own login) also prints undeclared
 * names. Unreadable, denied, incomplete or malformed input is unchecked, never clean. */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
// [key, plan type, api suffix, id field, name field]; r2 is listed separately (jurisdiction).
const TYPES = [
  ['d1', 'cloudflare_d1_database', 'd1/database', 'uuid', 'name'],
  ['kv', 'cloudflare_workers_kv_namespace', 'storage/kv/namespaces', 'id', 'title'],
  ['queues', 'cloudflare_queue', 'queues', 'queue_id', 'queue_name'],
  ['hyperdrive', 'cloudflare_hyperdrive_config', 'hyperdrive/configs', 'id', 'name'],
];
const KEYS = [...TYPES.map(t => t[0]), 'r2'];
const isObj = v => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isStr = v => typeof v === 'string' && v.length > 0;
const isInt = v => Number.isInteger(v) && v >= 0;
const sleep = ms => new Promise(r => setTimeout(r, ms));
class InvError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}
const need = (c, code = 'malformed_response') => {
  if (!c) throw new InvError(code);
};
const BASE = 'https://api.cloudflare.com/client/v4';
let TOKEN = '';
function readJson(path, missing, malformed) {
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    throw new InvError(missing);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new InvError(malformed);
  }
}
function parseArgs(argv) {
  const o = { names: false },
    opts = 'plan self-serve exceptions retention'.split(' ');
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--names') {
      o.names = true;
      continue;
    }
    need(opts.includes(argv[i]?.slice(2)) && isStr(argv[i + 1]), 'usage');
    o[argv[i].slice(2)] = argv[++i];
  }
  return o;
}
function walk(mod, declared, r2, account) {
  need(isObj(mod) && Array.isArray(mod.resources ?? []), 'malformed_plan');
  need(Array.isArray(mod.child_modules ?? []), 'malformed_plan');
  for (const r of mod.resources ?? []) {
    if (!isObj(r) || typeof r.type !== 'string') continue;
    const v = isObj(r.values) ? r.values : {};
    if (!account.value && isStr(v.account_id)) account.value = v.account_id;
    if (r.type === 'cloudflare_r2_bucket') {
      need(isStr(v.name) && isStr(v.jurisdiction ?? 'default'), 'malformed_plan');
      r2.add(`${v.jurisdiction ?? 'default'}:${v.name}`);
      continue;
    }
    const t = TYPES.find(x => x[1] === r.type);
    if (t && isStr(v.id)) declared.get(t[0]).add(v.id.split('/').pop());
  }
  for (const c of mod.child_modules ?? []) walk(c, declared, r2, account);
}
function loadPlan(path) {
  const plan = readJson(path, 'missing_plan', 'malformed_plan');
  need(isObj(plan), 'malformed_plan');
  const declared = new Map(KEYS.map(k => [k, new Set()])),
    r2 = new Set(),
    account = { value: null };
  const roots = [
    plan.prior_state?.values?.root_module,
    plan.planned_values?.values?.root_module,
  ].filter(isObj);
  need(roots.length, 'malformed_plan');
  for (const root of roots) walk(root, declared, r2, account);
  return { declared, r2, account: account.value };
}
function loadSelfServe(path) {
  const names = new Map(KEYS.map(k => [k, new Set()])),
    r2 = new Set();
  if (!path) return { names, r2 };
  const bad = () => need(false, 'malformed_self_serve');
  const obj = readJson(path, 'malformed_self_serve', 'malformed_self_serve');
  const colls = 'd1_databases r2_buckets kv_namespaces queues'.split(' ');
  if (!isObj(obj) || Object.keys(obj).some(k => !colls.includes(k))) bad();
  for (const c of colls) if (obj[c] != null && !isObj(obj[c]) && c !== 'kv_namespaces') bad();
  Object.keys(obj.d1_databases ?? {}).forEach(n => names.get('d1').add(n));
  Object.entries(obj.queues ?? {}).forEach(([n, e]) => {
    if (!isObj(e)) bad();
    names.get('queues').add(n);
  });
  Object.entries(obj.r2_buckets ?? {}).forEach(([n, e]) => {
    if (!isObj(e) || (e.jurisdiction != null && !isStr(e.jurisdiction))) bad();
    r2.add(`${e.jurisdiction || 'default'}:${n}`);
  });
  const kv = obj.kv_namespaces ?? [];
  if (!Array.isArray(kv) || kv.some(n => !isStr(n))) bad();
  kv.forEach(n => names.get('kv').add(n));
  return { names, r2 };
}
function loadExceptions(path) {
  const map = new Map();
  if (!path) return map;
  const bad = () => need(false, 'malformed_exceptions');
  const obj = readJson(path, 'malformed_exceptions', 'malformed_exceptions');
  if (!isObj(obj) || !Array.isArray(obj.exceptions)) bad();
  obj.exceptions.forEach(e => {
    const ok = isObj(e) && /^[0-9a-f]{64}$/.test(e.sha256 || '') && KEYS.includes(e.type);
    if (!ok || !isStr(e.reason) || !isStr(e.owner)) bad();
    map.set(e.sha256, e);
  });
  return map;
}
function loadRetention(path) {
  if (!path) throw new InvError('missing_retention');
  const obj = readJson(path, 'missing_retention', 'malformed_retention');
  if (!isObj(obj) || !Array.isArray(obj.buckets) || !obj.buckets.length)
    need(false, 'malformed_retention');
  obj.buckets.forEach(b =>
    need(
      isObj(b) &&
        isStr(b.bucket) &&
        isStr(b.jurisdiction) &&
        isInt(b.max_age_seconds) &&
        b.max_age_seconds,
      'malformed_retention'
    )
  );
  return obj.buckets;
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
    if (attempt < 2) {
      await sleep(100 * 2 ** attempt);
      return fetchResult(path, headers, allow404, attempt + 1);
    }
    throw new InvError('network');
  }
  if (res.status === 401 || res.status === 403) throw new InvError('denied');
  if (allow404 && res.status === 404) return null;
  if ((res.status === 429 || res.status >= 500) && attempt < 2) {
    await sleep(100 * 2 ** attempt);
    return fetchResult(path, headers, allow404, attempt + 1);
  }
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
async function listItems(type, a) {
  const items = [],
    seen = new Set();
  const add = (id, name) => {
    need(isStr(id) && isStr(name) && !seen.has(id));
    seen.add(id);
    items.push({ id, name });
  };
  if (type[0] === 'r2') {
    for (const jur of ['default', 'eu']) {
      let cursor = null,
        total = null,
        found = 0;
      for (let n = 0; ; n++) {
        need(n <= 10000);
        const q = cursor ? `&cursor=${encodeURIComponent(cursor)}` : '';
        const body = await fetchResult(`/accounts/${a}/r2/buckets?per_page=100${q}`, {
          'cf-r2-jurisdiction': jur,
        });
        need(Array.isArray(body.result?.buckets) && isInt(body.result_info?.total_count));
        if (total === null) total = body.result_info.total_count;
        need(body.result_info.total_count === total);
        for (const b of body.result.buckets) {
          add(`${jur}:${b?.name}`, b?.name);
          found++;
        }
        cursor = isStr(body.result_info.cursor) ? body.result_info.cursor : null;
        if (!cursor) break;
      }
      need(found === total);
    }
    return items;
  }
  const [, , suffix, idField, nameField] = type;
  let total = null;
  for (let p = 1; total === null || items.length < total; p++) {
    need(p <= 10000);
    const body = await fetchResult(`/accounts/${a}/${suffix}?page=${p}&per_page=100`);
    const i = body.result_info;
    need(Array.isArray(body.result) && isObj(i) && i.page === p && isInt(i.total_count));
    need(i.count === body.result.length && i.total_count === (total ?? i.total_count));
    if (total === null) total = i.total_count;
    if (!body.result.length) need(items.length === total);
    for (const item of body.result) add(item?.[idField], item?.[nameField]);
  }
  need(items.length === total);
  return items;
}
async function retentionMismatches(a, buckets) {
  let mismatches = 0;
  for (const b of buckets) {
    const path = `/accounts/${a}/r2/buckets/${encodeURIComponent(b.bucket)}/lifecycle`;
    const body = await fetchResult(path, { 'cf-r2-jurisdiction': b.jurisdiction }, true);
    if (body === null) {
      mismatches++;
      continue;
    }
    need(Array.isArray(body.result?.rules));
    const parts = body.result.rules
      .filter(r => r?.enabled === true && r?.deleteObjectsTransition)
      .map(r => ({ prefix: r.conditions?.prefix, c: r.deleteObjectsTransition?.condition }));
    const early = parts.some(
      p =>
        !isObj(p.c) ||
        p.c.type === 'Date' ||
        (p.c.type === 'Age' && (!isInt(p.c.maxAge) || p.c.maxAge < b.max_age_seconds))
    );
    const exact = parts.some(
      p => p.prefix === '' && p.c?.type === 'Age' && p.c.maxAge === b.max_age_seconds
    );
    if (early || !exact) mismatches++;
  }
  return mismatches;
}
async function checkType(type, ctx) {
  const key = type[0];
  try {
    const live = await listItems(type, ctx.account);
    const undeclared = live.filter(item => {
      const known =
        key === 'r2'
          ? ctx.declared.r2.has(item.id) || ctx.self.r2.has(item.id)
          : ctx.declared.declared.get(key).has(item.id) || ctx.self.names.get(key).has(item.name);
      const sha = createHash('sha256').update(`${key}:${item.id}`).digest('hex');
      return !known && !ctx.exceptions.has(sha);
    });
    ctx.names.push(...undeclared.map(i => ({ key, ...i })));
    return {
      key,
      state: undeclared.length ? 'drift' : 'clean',
      detail: `undeclared=${undeclared.length}`,
    };
  } catch (e) {
    return { key, state: 'unchecked', detail: `error=${e.code || 'malformed_response'}` };
  }
}
async function main() {
  const o = parseArgs(process.argv.slice(2));
  TOKEN = process.env.CLOUDFLARE_API_TOKEN || '';
  const empty = () => ({
    declared: new Map(KEYS.map(k => [k, new Set()])),
    r2: new Set(),
    account: null,
  });
  let declared = empty(),
    self = null,
    exceptions = new Map(),
    retention = null;
  let globalCode = null,
    retentionCode = null;
  try {
    need(TOKEN, 'missing_token');
    if (o.plan) declared = loadPlan(o.plan);
    else if (!o.names) throw new InvError('missing_plan');
    self = loadSelfServe(o['self-serve']);
    exceptions = loadExceptions(o.exceptions);
  } catch (e) {
    globalCode = e.code || 'malformed_plan';
  }
  const account = process.env.CLOUDFLARE_ACCOUNT_ID || declared.account;
  if (!globalCode && !account) globalCode = 'missing_account';
  if (!globalCode)
    try {
      retention = loadRetention(o.retention);
    } catch (e) {
      retentionCode = e.code || 'malformed_retention';
    }
  const ctx = { account, declared, self, exceptions, names: [] };
  const unchecked = key => ({ key, state: 'unchecked', detail: `error=${globalCode}` });
  const results = globalCode
    ? KEYS.map(unchecked)
    : await Promise.all([...TYPES, ['r2']].map(t => checkType(t, ctx)));
  if (globalCode) results.push(unchecked('r2-retention'));
  else if (retentionCode)
    results.push({ key: 'r2-retention', state: 'unchecked', detail: `error=${retentionCode}` });
  else
    try {
      const n = await retentionMismatches(account, retention);
      results.push({
        key: 'r2-retention',
        state: n ? 'drift' : 'clean',
        detail: `mismatches=${n}`,
      });
    } catch (e) {
      results.push({
        key: 'r2-retention',
        state: 'unchecked',
        detail: `error=${e.code || 'malformed_response'}`,
      });
    }
  for (const r of results) process.stdout.write(`inventory ${r.key} ${r.state} ${r.detail}\n`);
  if (o.names)
    for (const u of ctx.names) process.stdout.write(`undeclared ${u.key} ${u.name} ${u.id}\n`);
  if (results.some(r => r.state === 'unchecked')) process.exitCode = 1;
  else if (results.some(r => r.state === 'drift')) process.exitCode = 2;
}
main().catch(e => {
  const code = /^[a-z_]+$/.test(e?.code || '') ? e.code : 'malformed_response';
  for (const k of [...KEYS, 'r2-retention'])
    process.stdout.write(`inventory ${k} unchecked error=${code}\n`);
  process.exitCode = 1;
});
