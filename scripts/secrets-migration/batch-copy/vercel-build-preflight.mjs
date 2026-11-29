// D82/S1: prove the export hook actually runs. The exporter lives in each app's committed `build`
// script, so a Vercel project whose dashboard build command bypasses that script would deploy a
// build that never exports — and the receipts would be silently absent. Read the live project
// configuration through the API (never the repository) and refuse before any deployment.
const NEXT_FRAMEWORK = 'nextjs';
// A dashboard build command that runs the package script, and only that.
const PACKAGE_BUILD = /^(?:pnpm|npm|bun|yarn)(?:\s+-s)?(?:\s+run)?\s+build(?:\s|$)/;

/** Why the live project configuration cannot prove the hook runs, or admitted. */
export function admitProjectConfig({ project, config }) {
  try {
    if (config === null || typeof config !== 'object') return { outcome: 'invalid_input' };
    if (config.framework !== NEXT_FRAMEWORK) {
      return { outcome: 'unexpected_framework', framework: String(config.framework) };
    }
    const build = config.buildCommand;
    // Unset means the framework default, which for Next.js runs the package.json `build` script
    // when the project has one. Only an explicit override can bypass that script.
    if (build === undefined || build === null || build === '') {
      return { outcome: 'admitted', project, buildCommand: 'default' };
    }
    if (typeof build !== 'string' || !PACKAGE_BUILD.test(build)) {
      return { outcome: 'bypasses_build_script', buildCommand: String(build) };
    }
    return { outcome: 'admitted', project, buildCommand: build };
  } catch {
    return { outcome: 'invalid_input' };
  }
}

/**
 * Read one project's live configuration and decide. A refusal here must stop the run before any
 * deployment: restoring the dashboard value afterwards is the operator's one setting change.
 */
export async function runVercelBuildPreflight({
  project,
  projectId,
  teamId,
  token,
  fetchImpl = (url, init) => fetch(url, init),
  fetchTimeoutMs = 15_000,
}) {
  if (
    typeof project !== 'string' ||
    typeof projectId !== 'string' ||
    projectId === '' ||
    typeof token !== 'string' ||
    token === '' ||
    typeof fetchImpl !== 'function'
  ) {
    return { outcome: 'invalid_input' };
  }
  try {
    const query = teamId ? `?teamId=${encodeURIComponent(teamId)}` : '';
    const response = await fetchImpl(
      `https://api.vercel.com/v9/projects/${encodeURIComponent(projectId)}${query}`,
      {
        headers: { authorization: `Bearer ${token}` },
        redirect: 'manual',
        signal: AbortSignal.timeout(fetchTimeoutMs),
      }
    );
    if (response.status !== 200) return { outcome: 'unreadable', status: response.status };
    const config = await response.json();
    return admitProjectConfig({ project, config });
  } catch {
    // A wrong project id, an expired token and a network fault all land here: fail closed.
    return { outcome: 'unreadable' };
  }
}
