import 'server-only';
import { personalAwsComputeRouter } from '@/routers/aws-compute-router';
import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { organizationsRouter } from '@/routers/organizations/organization-router';
import { testRouter } from '@/routers/test-router';
import { debugRouter } from '@/routers/debug-router';
import { userRouter } from '@/routers/user-router';
import { adminRouter } from '@/routers/admin-router';
import { stepUpRouter } from '@/routers/step-up-router';
import { codeIndexingRouter } from '@/routers/code-indexing/code-indexing-router';
import { cliSessionsRouter } from '@/routers/cli-sessions-router';
import { cliSessionsV2Router } from '@/routers/cli-sessions-v2-router';
import { workspaceFoldersRouter } from '@/routers/workspace-folders-router';
import { todosRouter } from '@/routers/todos-router';
import { cloudAgentNextRouter } from '@/routers/cloud-agent-next-router';
import { cloudAgentNextFailuresRouter } from '@/routers/cloud-agent-next-failures-router';
import { githubAppsRouter } from '@/routers/github-apps-router';
import { gitlabRouter } from '@/routers/gitlab-router';
import { platformIntegrationsRouter } from '@/routers/platform-integrations-router';
import { slackRouter } from '@/routers/slack-router';
import { linearRouter } from '@/routers/linear-router';
import { dolthubRouter } from '@/routers/dolthub-router';
import { discordRouter } from '@/routers/discord-router';
import { codeReviewRouter } from '@/routers/code-reviews/code-reviews-router';
import { reviewMemoryRouter } from '@/routers/code-reviews/review-memory-router';
import { personalReviewAgentRouter } from '@/routers/code-reviews-router';
import { byokRouter } from '@/routers/byok-router';
import { openAiChatGptRouter } from '@/routers/openai-chatgpt-router';
import { claudeBillingRouter } from '@/routers/claude-billing-router';
import { securityAgentRouter } from '@/routers/security-agent-router';
import { securityAuditLogRouter } from '@/routers/security-audit-log-router';
import { appReportedMessagesRouter } from '@/routers/app-reported-messages-router';
import { kiloPassRouter } from '@/routers/kilo-pass-router';
import { creditsRouter } from '@/routers/credits-router';
import { agentProfilesRouter } from '@/routers/agent-profiles-router';
import { cloudAgentSettingsRouter } from '@/routers/cloud-agent-settings-router';
import { cloudEnvironmentsRouter } from '@/routers/cloud-environments-router';
import { webhookTriggersRouter } from '@/routers/webhook-triggers-router';
import { userFeedbackRouter } from '@/routers/user-feedback-router';
import { feedbackRouter } from '@/routers/feedback-router';
import { cloudAgentNextFeedbackRouter } from '@/routers/cloud-agent-next-feedback-router';
import { kiloChatRouter } from '@/routers/kilo-chat-router';
import { appShellRouter } from '@/routers/app-shell-router';
import { maintenanceRouter } from '@/routers/maintenance-router';
import { kiloclawRouter } from '@/routers/kiloclaw-router';
import { modelsRouter } from '@/routers/models-router';
import { codingPlansRouter } from '@/routers/coding-plans-router';
import { unifiedSessionsRouter } from '@/routers/unified-sessions-router';
import { activeSessionsRouter } from '@/routers/active-sessions-router';
import { sessionSyncRouter } from '@/routers/session-sync-router';
import { usageAnalyticsRouter } from '@/routers/usage-analytics-router';
import { autoRoutingAnalyticsRouter } from '@/routers/auto-routing-analytics-router';
import { autoRoutingRouter } from '@/routers/auto-routing-router';
import { requestLogsRouter } from '@/routers/request-logs-router';
import { modelPreferencesRouter } from '@/routers/model-preferences-router';
import { githubPrReviewRouter } from '@/routers/github-pr-review-router';
import { providerReviewRouter } from '@/routers/provider-review-router';
import { moderationRouter } from '@/routers/moderation-router';
import { userExportsRouter } from '@/routers/user-exports-router';
import { kfactoryRouter } from '@/routers/kfactory-router';
import { spendAlertRouter } from '@/routers/spend-alert-router';
import { customRouterBenchmarksRouter } from '@/routers/custom-router-benchmarks-router';
import { agentBriefingRouter } from '@/routers/agent-briefing-router';
import { computeBillingRouter } from '@/routers/compute-billing-router';
import { customLlmDataConsentRouter } from '@/routers/custom-llm-data-consent-router';
import { publicReportsRouter } from '@/routers/public-reports-router';
import { marketplaceRouter } from '@/routers/marketplace-router';
// Explicitly name the router record so declaration emit (used by @kilocode/trpc's
// `RootRouter` re-export) references each subrouter type instead of inlining the
// combined type, which exceeds TypeScript's serialization limit.
type RootRouterRecord = {
  awsCompute: typeof personalAwsComputeRouter;
  test: typeof testRouter;
  organizations: typeof organizationsRouter;
  debug: typeof debugRouter;
  user: typeof userRouter;
  admin: typeof adminRouter;
  stepUp: typeof stepUpRouter;
  codeIndexing: typeof codeIndexingRouter;
  cliSessions: typeof cliSessionsRouter;
  cliSessionsV2: typeof cliSessionsV2Router;
  workspaceFolders: typeof workspaceFoldersRouter;
  todos: typeof todosRouter;
  githubApps: typeof githubAppsRouter;
  gitlab: typeof gitlabRouter;
  platformIntegrations: typeof platformIntegrationsRouter;
  slack: typeof slackRouter;
  linear: typeof linearRouter;
  dolthub: typeof dolthubRouter;
  discord: typeof discordRouter;
  cloudAgentNext: typeof cloudAgentNextRouter;
  cloudAgentNextFailures: typeof cloudAgentNextFailuresRouter;
  codeReviews: typeof codeReviewRouter;
  reviewMemory: typeof reviewMemoryRouter;
  personalReviewAgent: typeof personalReviewAgentRouter;
  byok: typeof byokRouter;
  openAiChatGpt: typeof openAiChatGptRouter;
  claudeBilling: typeof claudeBillingRouter;
  securityAgent: typeof securityAgentRouter;
  securityAuditLog: typeof securityAuditLogRouter;
  appReportedMessages: typeof appReportedMessagesRouter;
  kiloPass: typeof kiloPassRouter;
  credits: typeof creditsRouter;
  agentProfiles: typeof agentProfilesRouter;
  cloudAgentSettings: typeof cloudAgentSettingsRouter;
  cloudEnvironments: typeof cloudEnvironmentsRouter;
  webhookTriggers: typeof webhookTriggersRouter;
  userFeedback: typeof userFeedbackRouter;
  feedback: typeof feedbackRouter;
  cloudAgentNextFeedback: typeof cloudAgentNextFeedbackRouter;
  kiloChat: typeof kiloChatRouter;
  appShell: typeof appShellRouter;
  maintenance: typeof maintenanceRouter;
  kiloclaw: typeof kiloclawRouter;
  models: typeof modelsRouter;
  codingPlans: typeof codingPlansRouter;
  unifiedSessions: typeof unifiedSessionsRouter;
  activeSessions: typeof activeSessionsRouter;
  sessionSync: typeof sessionSyncRouter;
  usageAnalytics: typeof usageAnalyticsRouter;
  autoRoutingAnalytics: typeof autoRoutingAnalyticsRouter;
  autoRouting: typeof autoRoutingRouter;
  requestLogs: typeof requestLogsRouter;
  modelPreferences: typeof modelPreferencesRouter;
  githubPrReview: typeof githubPrReviewRouter;
  providerReview: typeof providerReviewRouter;
  moderation: typeof moderationRouter;
  userExports: typeof userExportsRouter;
  kfactory: typeof kfactoryRouter;
  spendAlerts: typeof spendAlertRouter;
  customRouterBenchmarks: typeof customRouterBenchmarksRouter;
  agentBriefing: typeof agentBriefingRouter;
  computeBilling: typeof computeBillingRouter;
  customLlmDataConsent: typeof customLlmDataConsentRouter;
  publicReports: typeof publicReportsRouter;
  marketplace: typeof marketplaceRouter;
};

export const rootRouter: ReturnType<typeof createTRPCRouter<RootRouterRecord>> = createTRPCRouter({
  awsCompute: personalAwsComputeRouter,
  test: testRouter,
  organizations: organizationsRouter,
  debug: debugRouter,
  user: userRouter,
  admin: adminRouter,
  stepUp: stepUpRouter,
  codeIndexing: codeIndexingRouter,
  cliSessions: cliSessionsRouter,
  cliSessionsV2: cliSessionsV2Router,
  workspaceFolders: workspaceFoldersRouter,
  todos: todosRouter,
  githubApps: githubAppsRouter,
  gitlab: gitlabRouter,
  platformIntegrations: platformIntegrationsRouter,
  slack: slackRouter,
  linear: linearRouter,
  dolthub: dolthubRouter,
  discord: discordRouter,
  cloudAgentNext: cloudAgentNextRouter,
  cloudAgentNextFailures: cloudAgentNextFailuresRouter,
  codeReviews: codeReviewRouter,
  reviewMemory: reviewMemoryRouter,
  personalReviewAgent: personalReviewAgentRouter,
  byok: byokRouter,
  openAiChatGpt: openAiChatGptRouter,
  claudeBilling: claudeBillingRouter,
  securityAgent: securityAgentRouter,
  securityAuditLog: securityAuditLogRouter,
  appReportedMessages: appReportedMessagesRouter,
  kiloPass: kiloPassRouter,
  credits: creditsRouter,
  agentProfiles: agentProfilesRouter,
  cloudAgentSettings: cloudAgentSettingsRouter,
  cloudEnvironments: cloudEnvironmentsRouter,
  webhookTriggers: webhookTriggersRouter,
  userFeedback: userFeedbackRouter,
  feedback: feedbackRouter,
  cloudAgentNextFeedback: cloudAgentNextFeedbackRouter,
  kiloChat: kiloChatRouter,
  // Installed native builds reach the hand-off bridge through /api/trpc; the shell tRPC entry
  // exposes the same procedure to its own bundled pages.
  appShell: appShellRouter,
  maintenance: maintenanceRouter,
  kiloclaw: kiloclawRouter,
  models: modelsRouter,
  codingPlans: codingPlansRouter,
  unifiedSessions: unifiedSessionsRouter,
  activeSessions: activeSessionsRouter,
  sessionSync: sessionSyncRouter,
  usageAnalytics: usageAnalyticsRouter,
  autoRoutingAnalytics: autoRoutingAnalyticsRouter,
  autoRouting: autoRoutingRouter,
  requestLogs: requestLogsRouter,
  modelPreferences: modelPreferencesRouter,
  githubPrReview: githubPrReviewRouter,
  providerReview: providerReviewRouter,
  moderation: moderationRouter,
  userExports: userExportsRouter,
  kfactory: kfactoryRouter,
  spendAlerts: spendAlertRouter,
  customRouterBenchmarks: customRouterBenchmarksRouter,
  agentBriefing: agentBriefingRouter,
  computeBilling: computeBillingRouter,
  customLlmDataConsent: customLlmDataConsentRouter,
  publicReports: publicReportsRouter,
  marketplace: marketplaceRouter,
});
// export type definition of API
export type RootRouter = typeof rootRouter;
