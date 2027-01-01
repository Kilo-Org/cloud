import 'server-only';
import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { appShellRouter } from '@/routers/app-shell-router';
import { discordRouter } from '@/routers/discord-router';
import { githubAppsRouter } from '@/routers/github-apps-router';
import { gitlabRouter } from '@/routers/gitlab-router';
import { linearRouter } from '@/routers/linear-router';
import { modelsRouter } from '@/routers/models-router';
import {
  appShellOrganizationTrialStatus,
  organizationsRouter,
} from '@/routers/organizations/organization-router';
import { slackRouter } from '@/routers/slack-router';
import { userRouter } from '@/routers/user-router';

/**
 * The procedures `/app-shell/api/trpc` publishes.
 *
 * The shell runs in the native app's in-app browser with a cookie scoped to
 * `/app-shell` as its whole identity, so whatever this entry point mounts is
 * reachable by anyone holding a shell session. Mounting `rootRouter` here would
 * publish the whole web API — billing included — to that credential, which no
 * shell page needs. This router therefore holds exactly the procedures the
 * shell pages and the components they render call, and nothing else:
 *
 * - `models.selectorList` and `models.preferred`: the model picker on the
 *   integration pages, which reads the selectable list and the preferred
 *   ordering `ModelCombobox` groups it by.
 * - `models.aliasTargets`: the narrow alias-target lookup shared by custom
 *   router surfaces that render in the shell.
 * - `user.*`: the connected-accounts page's provider list, link and unlink,
 *   plus the Discord guild status card. Link and unlink refuse the shell
 *   credential (they need the account's browser session and an emailed code),
 *   so the shell page shows the list without those actions; they stay mounted
 *   because the shared cards name them.
 * - `organizations.withMembers`, `seats`, and `trialStatus`: the SSO and
 *   data-collection cards, which load the organization row and its read-only status.
 * - `organizations.sso.getConfig` and
 *   `organizations.settings.updateDataCollection`: the SSO and
 *   data-collection cards' own read and write. The card's
 *   `generateAdminPortalLink` action is a web-only admin procedure and is not
 *   mounted: the shell credential must not carry an admin action.
 * - `githubApps.*`, `gitlab.*`, `slack.*`, `linear.*`, `discord.*`: the
 *   provider detail pages' installation reads and connection actions, including
 *   `githubApps.listRepositories` for loading the full repository list on
 *   demand from the bounded installation preview. The organization-only GitHub
 *   procedures are absent because the shell suppresses the components that call
 *   them.
 *
 * Adding a procedure here widens that credential, so a page that needs a new
 * one must add it deliberately, with the same auth middleware it already uses.
 */
export const appShellProceduresRouter = createTRPCRouter({
  appShell: {
    mintHandoff: appShellRouter.mintHandoff,
  },
  models: {
    selectorList: modelsRouter.selectorList,
    preferred: modelsRouter.preferred,
    aliasTargets: modelsRouter.aliasTargets,
  },
  user: {
    getAuthProviders: userRouter.getAuthProviders,
    linkAuthProvider: userRouter.linkAuthProvider,
    unlinkAuthProvider: userRouter.unlinkAuthProvider,
    getDiscordGuildStatus: userRouter.getDiscordGuildStatus,
    verifyDiscordGuildMembership: userRouter.verifyDiscordGuildMembership,
  },
  organizations: {
    withMembers: organizationsRouter.withMembers,
    seats: organizationsRouter.seats,
    trialStatus: appShellOrganizationTrialStatus,
    sso: {
      getConfig: organizationsRouter.sso.getConfig,
    },
    settings: {
      updateDataCollection: organizationsRouter.settings.updateDataCollection,
    },
  },
  githubApps: {
    getAppType: githubAppsRouter.getAppType,
    getInstallation: githubAppsRouter.getInstallation,
    checkUserPendingInstallation: githubAppsRouter.checkUserPendingInstallation,
    listIntegrations: githubAppsRouter.listIntegrations,
    listRepositories: githubAppsRouter.listRepositories,
    mintInstallState: githubAppsRouter.mintInstallState,
    cancelPendingInstallation: githubAppsRouter.cancelPendingInstallation,
    refreshInstallation: githubAppsRouter.refreshInstallation,
    uninstallApp: githubAppsRouter.uninstallApp,
    updateModel: githubAppsRouter.updateModel,
    devAddInstallation: githubAppsRouter.devAddInstallation,
  },
  gitlab: {
    getInstallation: gitlabRouter.getInstallation,
    validateInstance: gitlabRouter.validateInstance,
    validatePAT: gitlabRouter.validatePAT,
    connectWithPAT: gitlabRouter.connectWithPAT,
    disconnect: gitlabRouter.disconnect,
    refreshRepositories: gitlabRouter.refreshRepositories,
  },
  slack: {
    getInstallation: slackRouter.getInstallation,
    uninstallApp: slackRouter.uninstallApp,
    testConnection: slackRouter.testConnection,
    updateModel: slackRouter.updateModel,
    devRemoveDbRowOnly: slackRouter.devRemoveDbRowOnly,
  },
  linear: {
    getInstallation: linearRouter.getInstallation,
    uninstallApp: linearRouter.uninstallApp,
    updateModel: linearRouter.updateModel,
    devRemoveDbRowOnly: linearRouter.devRemoveDbRowOnly,
  },
  discord: {
    getInstallation: discordRouter.getInstallation,
    uninstallApp: discordRouter.uninstallApp,
    testConnection: discordRouter.testConnection,
    updateModel: discordRouter.updateModel,
    devRemoveDbRowOnly: discordRouter.devRemoveDbRowOnly,
  },
});
