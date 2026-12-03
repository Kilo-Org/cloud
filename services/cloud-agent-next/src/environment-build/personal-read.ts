/**
 * The exact environment-build reads one personal browser session may reach. The web app mints
 * `cloud-agent-next:environment-build.read` from a scoped browser session; the Worker admits that
 * token only on these two GET paths, and only while `UTS_ENVIRONMENT_BUILD_READ_ACCEPT` is on.
 * Build, cancel and the deletion notice stay on the customer token, because they mutate.
 */
export const PERSONAL_ENVIRONMENT_BUILD_READ_SCOPE = 'cloud-agent-next:environment-build.read';

export type PersonalEnvironmentBuildRead = 'getEnvironmentBuildStatus' | 'getEnvironmentBuildLogs';

/** Each read's own exact request path; every other path keeps its existing admission. */
export const PERSONAL_ENVIRONMENT_BUILD_READ_PATHS: Readonly<
  Record<string, PersonalEnvironmentBuildRead | undefined>
> = {
  '/trpc/getEnvironmentBuildStatus': 'getEnvironmentBuildStatus',
  '/trpc/getEnvironmentBuildLogs': 'getEnvironmentBuildLogs',
};

/** The same two reads by tRPC procedure name, for the router's own guard. */
export const PERSONAL_ENVIRONMENT_BUILD_READ_PROCEDURES: Readonly<Record<string, true>> = {
  getEnvironmentBuildStatus: true,
  getEnvironmentBuildLogs: true,
};
