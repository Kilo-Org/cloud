#!/usr/bin/env node
/** Read-only Cloudflare inventory vs the saved plan, self-serve requests and hashed exceptions.
 * Default output is fixed type/state/count lines only; --names (local, own login) also prints
 * undeclared names. Unreadable, denied, incomplete or malformed input is unchecked, never clean. */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
// [key, plan type, api suffix, id field, name field]; r2 is separate (jurisdiction header).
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
let TOKEN = '',
  BASE = 'https://api.cloudflare.com/client/v4';
function parseArgs(argv) {
  const o = { names: false };
  const opts = ['plan', 'self-serve', 'exceptions', 'retention', 'account', 'api-base'];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--names') {
      o.names = true;
      continue;
    }
    const key = argv[i]?.startsWith('--') ? argv[i].slice(2) : '';
    need(opts.includes(key) && isStr(argv[i + 1]), 'usage');
    o[key] = argv[++i];
  }
  return o;
}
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
    r2 = new Set();
  const account = { value: null };
  const roots = [plan.prior_state?.values?.root_module];
  roots.push(plan.planned_values?.values?.root_module);
  const present = roots.filter(isObj);
  need(present.length, 'malformed_plan');
  for (const root of present) walk(root, declared, r2, account);
  return { declared, r2, account: account.value };
}
function loadSelfServe(path) {
  const names = new Map(KEYS.map(k => [k, new Set()])),
    r2 = new Set();
  const bad = () => need(false, 'malformed_self_serve');
  if (!path) return { names, r2 };
  const obj = readJson(path, 'malformed_self_serve', 'malformed_self_serve');
  const colls = ['d1_databases', 'r2_buckets', 'kv_namespaces', 'queues'];
  if (!isObj(obj) || Object.keys(obj).some(k => !colls.includes(k))) bad();
  for (const c of ['d1_databases', 'r2_buckets', 'queues'])
    if (obj[c] != null && !isObj(obj[c])) bad();
  for (const n of Object.keys(obj.d1_databases ?? {})) names.get('d1').add(n);
  for (const [n, e] of Object.entries(obj.queues ?? {})) {
    if (!isObj(e)) bad();
    names.get('queues').add(n);
  }
  for (const [n, e] of Object.entries(obj.r2_buckets ?? {})) {
    if (!isObj(e) || (e.jurisdiction != null && !isStr(e.jurisdiction))) bad();
    r2.add(`${e.jurisdiction || 'default'}:${n}`);
  }
  const kv = obj.kv_namespaces ?? [];
  if (!Array.isArray(kv) || kv.some(n => !isStr(n)) || new Set(kv).size !== kv.length) bad();
  for (const n of kv) names.get('kv').add(n);
  return { names, r2 };
}
function loadExceptions(path) {
  const map = new Map();
  if (!path) return map;
  const bad = () => need(false, 'malformed_exceptions');
  const obj = readJson(path, 'malformed_exceptions', 'malformed_exceptions');
  if (!isObj(obj) || !Array.isArray(obj.exceptions)) bad();
  for (const e of obj.exceptions) {
    const ok = isObj(e) && /^[0-9a-f]{64}$/.test(e.sha256 || '') && KEYS.includes(e.type);
    if (!ok || !isStr(e.reason) || !isStr(e.owner) || map.has(e.sha256)) bad();
    map.set(e.sha256, e);
  }
  return map;
}
function loadRetention(path) {
  if (!path) throw new InvError('missing_retention');
  const obj = readJson(path, 'missing_retention', 'malformed_retention');
  if (!isObj(obj) || !Array.isArray(obj.buckets) || !obj.buckets.length)
    need(false, 'malformed_retention');
  const seen = new Set();
  for (const b of obj.buckets) {
    const ok = isObj(b) && isStr(b.bucket) && isStr(b.jurisdiction);
    need(ok && isInt(b.max_age_seconds) && b.max_age_seconds, 'malformed_retention');
    need(!seen.has(`${b.jurisdiction}:${b.bucket}`), 'malformed_retention');
    seen.add(`${b.jurisdiction}:${b.bucket}`);
  }
  return obj.buckets;
}
async function fetchResult(path, headers = {}, allow404 = false) {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(BASE + path, {
        redirect: 'error',
        signal: AbortSignal.timeout(15000),
        headers: { Authorization: `Bearer ${TOKEN}`, ...headers },
      });
      if (res.status === 401 || res.status === 403) throw new InvError('denied');
      if (allow404 && res.status === 404) return null;
      if (res.status === 429 || res.status >= 500) {
        if (attempt < 2) {
          await sleep(100 * 2 ** attempt);
          continue;
        }
        throw new InvError(`http_${res.status}`);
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
    } catch (e) {
      if (e instanceof InvError) throw e;
      if (attempt < 2) {
        await sleep(100 * 2 ** attempt);
        continue;
      }
      throw new InvError('network');
    }
  }
}
async function listPaged(type, a) {
  const [, , suffix, idField, nameField] = type;
  const items = [],
    seen = new Set();
  let total = null,
    perPage = null,
    totalPages = null;
  for (let p = 1; totalPages === null || p <= totalPages; p++) {
    need(p <= 10000);
    const body = await fetchResult(`/accounts/${a}/${suffix}?page=${p}&per_page=100`);
    const i = body.result_info,
      okInfo = isObj(i) && i.page === p && isInt(i.per_page) && i.per_page;
    need(
      Array.isArray(body.result) && okInfo && isInt(i.total_count) && i.count === body.result.length
    );
    if (i.total_pages !== undefined)
      need(i.total_pages === Math.max(1, Math.ceil(i.total_count / i.per_page)));
    if (total === null) {
      total = i.total_count;
      perPage = i.per_page;
      totalPages = total ? Math.ceil(total / perPage) : 1;
    }
    need(i.total_count === total && i.per_page === perPage);
    for (const item of body.result) {
      need(
        isObj(item) && isStr(item[idField]) && isStr(item[nameField]) && !seen.has(item[idField])
      );
      seen.add(item[idField]);
      items.push({ id: item[idField], name: item[nameField] });
    }
  }
  need(items.length === total);
  return items;
}
async function listR2(a) {
  const items = [];
  for (const jur of ['default', 'eu']) {
    let cursor = null,
      total = null,
      found = 0;
    const seenCursors = new Set(),
      seenNames = new Set();
    for (;;) {
      need(seenCursors.size <= 10000);
      const q = cursor ? `&cursor=${encodeURIComponent(cursor)}` : '';
      const body = await fetchResult(`/accounts/${a}/r2/buckets?per_page=100${q}`, {
        'cf-r2-jurisdiction': jur,
      });
      const i = body.result_info,
        buckets = body.result?.buckets;
      need(Array.isArray(buckets) && isObj(i) && isInt(i.total_count));
      if (total === null) total = i.total_count;
      need(i.total_count === total);
      for (const b of buckets) {
        need(isObj(b) && isStr(b.name) && !seenNames.has(b.name));
        seenNames.add(b.name);
        items.push({ id: `${jur}:${b.name}`, name: b.name });
        found++;
      }
      const next = i.cursor;
      if (next == null || next === '') break;
      need(isStr(next) && !seenCursors.has(next));
      seenCursors.add(next);
      cursor = next;
    }
    need(found === total);
  }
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
    const age = r =>
      r?.enabled === true &&
      r?.conditions?.prefix === '' &&
      r?.deleteObjectsTransition?.condition?.type === 'Age'
        ? r.deleteObjectsTransition.condition.maxAge
        : null;
    const earlier = body.result.rules.some(r => {
      const x = age(r);
      return isInt(x) && x > 0 && x < b.max_age_seconds;
    });
    if (!body.result.rules.some(r => age(r) === b.max_age_seconds) || earlier) mismatches++;
  }
  return mismatches;
}
async function main() {
  const o = parseArgs(process.argv.slice(2));
  TOKEN = process.env.CLOUDFLARE_API_TOKEN || '';
  BASE = (o['api-base'] || BASE).replace(/\/+$/, '');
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
  const account = o.account || process.env.CLOUDFLARE_ACCOUNT_ID || declared.account;
  if (!globalCode && !account) globalCode = 'missing_account';
  if (!globalCode)
    try {
      retention = loadRetention(o.retention);
    } catch (e) {
      retentionCode = e.code || 'malformed_retention';
    }
  const results = [],
    undeclaredAll = [];
  const emit = (key, state, detail) => results.push({ key, state, detail });
  for (const type of [...TYPES, ['r2']]) {
    const key = type[0];
    if (globalCode) {
      emit(key, 'unchecked', `error=${globalCode}`);
      continue;
    }
    try {
      const live = key === 'r2' ? await listR2(account) : await listPaged(type, account);
      const hash = id => createHash('sha256').update(`${key}:${id}`).digest('hex');
      const undeclared = live.filter(item => {
        const known =
          key === 'r2'
            ? declared.r2.has(item.id) || self.r2.has(item.id)
            : declared.declared.get(key).has(item.id) || self.names.get(key).has(item.name);
        return !known && !exceptions.has(hash(item.id));
      });
      undeclaredAll.push(...undeclared.map(i => ({ key, ...i })));
      emit(key, undeclared.length ? 'drift' : 'clean', `undeclared=${undeclared.length}`);
    } catch (e) {
      emit(key, 'unchecked', `error=${e.code || 'malformed_response'}`);
    }
  }
  if (globalCode) emit('r2-retention', 'unchecked', `error=${globalCode}`);
  else if (retentionCode) emit('r2-retention', 'unchecked', `error=${retentionCode}`);
  else
    try {
      const n = await retentionMismatches(account, retention);
      emit('r2-retention', n ? 'drift' : 'clean', `mismatches=${n}`);
    } catch (e) {
      emit('r2-retention', 'unchecked', `error=${e.code || 'malformed_response'}`);
    }
  for (const r of results) process.stdout.write(`inventory ${r.key} ${r.state} ${r.detail}\n`);
  if (o.names)
    for (const u of undeclaredAll) process.stdout.write(`undeclared ${u.key} ${u.name} ${u.id}\n`);
  if (results.some(r => r.state === 'unchecked')) process.exitCode = 1;
  else if (results.some(r => r.state === 'drift')) process.exitCode = 2;
}
main().catch(e => {
  const code = /^[a-z_]+$/.test(e?.code || '') ? e.code : 'malformed_response';
  for (const k of [...KEYS, 'r2-retention'])
    process.stdout.write(`inventory ${k} unchecked error=${code}\n`);
  process.exitCode = 1;
});
