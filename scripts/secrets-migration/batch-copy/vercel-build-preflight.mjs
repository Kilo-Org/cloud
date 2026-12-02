// D82/S1: prove the export hook actually runs. The exporter lives in each app's committed `build`
// script, so a Vercel project whose dashboard build command overrides that script would deploy a
// build that never exports — and a build that merely starts with the script can still catch its
// failure. Read the live project configuration through the API (never the repository) and admit
// only the exact commands that run the package script unchanged.
const NEXT_FRAMEWORK = 'nextjs';

// An unset command is the framework default: for Next.js that runs the package `build` script.
// A set command must be one of these exact strings; anything else (a wrapper, a chain, a different
// package manager invocation) can suppress the hook's failure and is refused.
const ALLOWED_BUILD_COMMANDS = Object.freeze(['pnpm run build', 'pnpm build', 'npm run build']);

/** Why the live project configuration cannot prove the hook runs, or admitted. */
export function admitProjectConfig({ project, config }) {
  try {
    if (config === null || typeof config !== 'object') return { outcome: 'invalid_input' };
    if (config.framework !== NEXT_FRAMEWORK) {
      return { outcome: 'unexpected_framework', framework: String(config.framework) };
    }
    const build = config.buildCommand;
    if (build === undefined || build === null || build === '') {
      return { outcome: 'admitted', project, buildCommand: 'default' };
    }
    if (typeof build !== 'string' || !ALLOWED_BUILD_COMMANDS.includes(build)) {
      // The command text never leaves this module: it can carry an inline value.
      return { outcome: 'bypasses_build_script' };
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
