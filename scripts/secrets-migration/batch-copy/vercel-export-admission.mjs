// D82/S1: admission for the Vercel production exporter. The hook runs inside a Vercel build, so
// the project name arrives as the argument the project's own build command passes; the rest comes
// from the build environment. A preview, development or custom-environment build refuses, because
// its variables are not production values. Nothing here authenticates metadata: the writer token
// present in the build environment is what starts an export, and the build command is the only
// caller.

/** Every Vercel project whose production environment this export covers. */
export const VERCEL_PROJECTS = Object.freeze([
  'kilocode-app',
  'kilocode-ai-gateway',
  'kilocode-ai-gateway-secure-proxy',
]);

export function admitVercelBuild({ project, buildMetadata }) {
  try {
    if (typeof project !== 'string' || !VERCEL_PROJECTS.includes(project)) {
      return { outcome: 'unreviewed_project' };
    }
    if (buildMetadata === null || typeof buildMetadata !== 'object') {
      return { outcome: 'invalid_input' };
    }
    // Vercel sets VERCEL_ENV to the deployment target: production, preview or development. A
    // custom environment (staging) is a preview deployment with VERCEL_TARGET_ENV naming it.
    if (buildMetadata.VERCEL_ENV !== 'production') return { outcome: 'not_production' };
    if (
      buildMetadata.VERCEL_TARGET_ENV !== undefined &&
      buildMetadata.VERCEL_TARGET_ENV !== 'production'
    ) {
      return { outcome: 'not_production' };
    }
    return { outcome: 'admitted', project, environment: 'production' };
  } catch {
    return { outcome: 'invalid_input' };
  }
}
