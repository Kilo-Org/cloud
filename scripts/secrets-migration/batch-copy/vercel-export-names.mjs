// D82/S1: which names one Vercel project's production environment exports. The export workflow
// reads them from the live project (metadata only: a value is never requested or decrypted), plus
// the team's shared variables linked to that project, so the copy list is the project's configured
// production environment — not whatever a build environment happens to contain.
import { fileURLToPath } from 'node:url';

// The export deployment's own build-time variables. They are never a migration source.
const CONTROL_NAMES = Object.freeze([
  'STEP1_WRITER_TOKEN',
  'STEP1_EXPORT_RUN',
  'STEP1_EXPORT_NAMES',
  'STEP1_SHARED_NAMES',
]);

// The token-service cutovers (STS, UTS) own every name under their prefixes.
const TOKEN_SERVICE_PREFIXES = Object.freeze(['STS_', 'UTS_']);

function text(value) {
  return typeof value === 'string' ? value : '';
}

/** The environments an environment-variable row applies to. */
function targets(row) {
  const target = row?.target;
  if (Array.isArray(target)) return target.map(text);
  if (typeof target === 'string') return [target];
  return [];
}

/**
 * The name of one row that applies to production, or why the row is malformed. Every row the API
 * returns is either a production source, a deliberate exclusion, or a broken reply: the last one
 * must fail the run rather than shrink the copy.
 */
function productionRow(row) {
  if (row === null || typeof row !== 'object') return { malformed: 'row' };
  const name = row.key;
  if (typeof name !== 'string' || name === '') return { malformed: 'key' };
  if (!Array.isArray(row.target)) return { malformed: 'target' };
  if (!targets(row).includes('production')) return { skip: true };
  if (CONTROL_NAMES.includes(name)) return { excluded: 'control' };
  for (const prefix of TOKEN_SERVICE_PREFIXES) {
    if (name.startsWith(prefix)) return { excluded: 'token_service' };
  }
  return { name };
}

/**
 * The names one project's production environment exports, and which of them come from a shared
 * variable. A project row wins over a shared row of the same name; a malformed row is an error.
 */
export function selectExportNames({ projectRows, sharedRows }) {
  if (!Array.isArray(projectRows) || !Array.isArray(sharedRows)) {
    return { outcome: 'invalid_input' };
  }
  const project = new Set();
  const shared = new Set();
  for (const [rows, into] of [
    [projectRows, project],
    [sharedRows, shared],
  ]) {
    for (const row of rows) {
      const selected = productionRow(row);
      if (selected.malformed !== undefined) {
        return { outcome: 'malformed_row', field: selected.malformed };
      }
      if (selected.name !== undefined) into.add(selected.name);
    }
  }
  // A value the project defines itself is the one the build reads, so it is not a shared name.
  const sharedNames = [...shared].filter(name => !project.has(name)).sort();
  return { outcome: 'ok', names: [...project, ...sharedNames].sort(), sharedNames };
}

// The shared store answers with `{ data, pagination }`; one page per request, bounded so a broken
// pagination cannot loop forever.
const MAX_SHARED_PAGES = 20;

/**
 * The rows of one shared-store page that are linked to the project, plus the token of the next
 * page. A page without a pagination object, or without its `next` key, is unusable: only an
 * explicit `null` says the list has ended.
 */
function sharedPageOf(body, projectId) {
  const rows = body?.data;
  if (!Array.isArray(rows)) return { error: 'data' };
  const pagination = body?.pagination;
  if (pagination === null || typeof pagination !== 'object' || !Object.hasOwn(pagination, 'next')) {
    return { error: 'pagination' };
  }
  const linked = [];
  for (const row of rows) {
    const projects = row?.projectId;
    if (!Array.isArray(projects)) return { error: 'projectId' };
    if (!projects.includes(projectId)) continue;
    linked.push(row);
  }
  const next = pagination.next;
  if (next === null) return { rows: linked, next: undefined, done: true };
  if (typeof next !== 'string' && typeof next !== 'number') return { error: 'pagination.next' };
  return { rows: linked, next: String(next) };
}

/**
 * Read one project's environment variables and the team's shared variables linked to it. Any
 * refusal, fault or unreadable body is an error: the caller must not deploy without a list.
 */
export async function readProductionNames({
  projectId,
  teamId,
  token,
  fetchImpl = (url, init) => fetch(url, init),
  fetchTimeoutMs = 15_000,
}) {
  if (
    typeof projectId !== 'string' ||
    projectId === '' ||
    typeof token !== 'string' ||
    token === '' ||
    typeof fetchImpl !== 'function'
  ) {
    return { outcome: 'invalid_input' };
  }
  const read = async path => {
    const response = await fetchImpl(`https://api.vercel.com${path}`, {
      headers: { authorization: `Bearer ${token}` },
      redirect: 'manual',
      signal: AbortSignal.timeout(fetchTimeoutMs),
    });
    if (response.status !== 200) return { status: response.status };
    return { body: await response.json() };
  };
  const query = new URLSearchParams();
  if (teamId) query.set('teamId', teamId);

  try {
    // Values are never requested: the project list is metadata only.
    const projectQuery = new URLSearchParams(query);
    projectQuery.set('decrypt', 'false');
    const projectReply = await read(
      `/v9/projects/${encodeURIComponent(projectId)}/env?${projectQuery}`
    );
    if (projectReply.body === undefined || !Array.isArray(projectReply.body?.envs)) {
      return {
        outcome: 'unreadable',
        ...(projectReply.status ? { status: projectReply.status } : {}),
      };
    }
    // The shared store is paginated: follow `pagination.next` until it runs out. A page we cannot
    // read, a pagination that does not advance, or more pages than we allow is an error rather
    // than a shorter inventory.
    const sharedRows = [];
    const tokens = new Set();
    let next;
    for (let page = 0; ; page++) {
      if (page >= MAX_SHARED_PAGES) return { outcome: 'unreadable' };
      const sharedQuery = new URLSearchParams(query);
      sharedQuery.set('projectId', projectId);
      // The shared store pages backwards from `until`, as the REST pagination guide documents.
      if (next !== undefined) sharedQuery.set('until', next);
      const sharedReply = await read(`/v1/env?${sharedQuery}`);
      if (sharedReply.body === undefined) {
        return {
          outcome: 'unreadable',
          ...(sharedReply.status ? { status: sharedReply.status } : {}),
        };
      }
      const sharedPage = sharedPageOf(sharedReply.body, projectId);
      if (sharedPage.error !== undefined) {
        return { outcome: 'malformed_row', field: sharedPage.error };
      }
      sharedRows.push(...sharedPage.rows);
      if (sharedPage.done === true) break;
      if (tokens.has(sharedPage.next)) return { outcome: 'unreadable' };
      tokens.add(sharedPage.next);
      next = sharedPage.next;
    }
    return selectExportNames({
      projectRows: projectReply.body.envs,
      sharedRows,
    });
  } catch {
    // A wrong project id, an expired token, a broken body and a network fault all land here.
    return { outcome: 'unreadable' };
  }
}

async function main(args) {
  const [project, ...rest] = args;
  if (typeof project !== 'string' || project === '' || rest.length > 0) {
    console.error('Usage: vercel-export-names.mjs <vercel-project>');
    return 2;
  }
  const result = await readProductionNames({
    projectId: process.env.VERCEL_PROJECT_ID,
    teamId: process.env.VERCEL_ORG_ID,
    token: process.env.VERCEL_TOKEN,
  });
  if (result.outcome !== 'ok') {
    console.error(
      `[vercel-export] ${project} ${result.outcome}` +
        (result.status === undefined ? '' : ` HTTP ${result.status}`)
    );
    return 1;
  }
  console.error(
    `[vercel-export] ${project} names=${result.names.length} shared=${result.sharedNames.length}`
  );
  console.log(result.names.join(','));
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = await main(process.argv.slice(2));
}
