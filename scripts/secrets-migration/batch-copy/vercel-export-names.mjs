// D82/S1: which names one Vercel project's production environment exports. The export workflow
// reads them from the live project (metadata only: the value is never requested or decrypted), so
// the copy list is the project's configured production names — not whatever a build environment
// happens to contain, which also holds platform and builder variables the cutover does not own.
import { fileURLToPath } from 'node:url';

// The export deployment's own build-time variables. They are never a migration source.
export const CONTROL_NAMES = Object.freeze([
  'STEP1_WRITER_TOKEN',
  'STEP1_EXPORT_RUN',
  'STEP1_EXPORT_NAMES',
]);

// Vercel system variables and the build-system variables a Vercel build injects. None of them is
// project configuration, so none is copied even if the project lists it.
export const SYSTEM_PREFIXES = Object.freeze(['VERCEL_', 'NEXT_PUBLIC_VERCEL_', 'NX_', 'TURBO_']);

// The token-service cutovers (STS, UTS) own every name under their prefixes.
export const TOKEN_SERVICE_PREFIXES = Object.freeze(['STS_', 'UTS_']);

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

/** Why a configured row is not an export source, or undefined when it is. */
export function exclusionReason(row) {
  try {
    const name = row?.key;
    if (typeof name !== 'string' || name === '') return 'unreadable';
    // Vercel-managed system variables arrive with type `system`.
    if (row?.system === true || row?.type === 'system') return 'system';
    if (!targets(row).includes('production')) return 'not_production';
    if (CONTROL_NAMES.includes(name)) return 'control';
    for (const prefix of SYSTEM_PREFIXES) if (name.startsWith(prefix)) return 'system';
    for (const prefix of TOKEN_SERVICE_PREFIXES) {
      if (name.startsWith(prefix)) return 'token_service';
    }
    return undefined;
  } catch {
    return 'unreadable';
  }
}

/** The names one project's production environment exports, sorted, with every exclusion reason. */
export function selectExportNames(rows) {
  const names = new Set();
  const excluded = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    const reason = exclusionReason(row);
    if (reason === undefined) names.add(row.key);
    else excluded.push({ name: text(row?.key), reason });
  }
  return { names: [...names].sort(), excluded };
}

/**
 * Read one project's environment variables and select the production names to export. Any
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
  try {
    const query = new URLSearchParams();
    if (typeof teamId === 'string' && teamId !== '') query.set('teamId', teamId);
    query.set('decrypt', 'false');
    const response = await fetchImpl(
      `https://api.vercel.com/v9/projects/${encodeURIComponent(projectId)}/env?${query}`,
      {
        headers: { authorization: `Bearer ${token}` },
        redirect: 'manual',
        signal: AbortSignal.timeout(fetchTimeoutMs),
      }
    );
    if (response.status !== 200) return { outcome: 'unreadable', status: response.status };
    const body = await response.json();
    const rows = Array.isArray(body?.envs) ? body.envs : undefined;
    if (rows === undefined) return { outcome: 'unreadable' };
    const { names, excluded } = selectExportNames(rows);
    return { outcome: 'ok', names, excluded };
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
  // stdout is the comma-separated list and nothing else: the workflow stores it in GITHUB_ENV.
  console.error(
    `[vercel-export] ${project} names=${result.names.length} excluded=${result.excluded.length}`
  );
  console.log(result.names.join(','));
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = await main(process.argv.slice(2));
}
