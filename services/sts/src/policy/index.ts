import aiGatewayPolicy from '../../policy/ai-gateway.yaml';
import auditRelayPolicy from '../../policy/audit-relay.yaml';
import autoRoutingBenchmarkPolicy from '../../policy/auto-routing-benchmark.yaml';
import autoRoutingPolicy from '../../policy/auto-routing.yaml';
import bouncerWatchPolicy from '../../policy/bouncer-watch.yaml';
import ciCloudAgentSentryPolicy from '../../policy/ci-cloud-agent-sentry.yaml';
import ciCloudCatalogMergePolicy from '../../policy/ci-cloud-catalog-merge.yaml';
import ciCloudExtensionReleasePolicy from '../../policy/ci-cloud-extension-release.yaml';
import ciCommunityDashboardCronPolicy from '../../policy/ci-community-dashboard-cron.yaml';
import ciDbMigrateAppPolicy from '../../policy/ci-db-migrate-app.yaml';
import ciDeployBouncerPolicy from '../../policy/ci-deploy-bouncer.yaml';
import ciDeployCloudMcpCatalogPolicy from '../../policy/ci-deploy-cloud-mcp-catalog.yaml';
import ciDeployCloudO11yPolicy from '../../policy/ci-deploy-o11y.yaml';
import ciDeployStsPolicy from '../../policy/ci-deploy-sts.yaml';
import ciDeployUtsPolicy from '../../policy/ci-deploy-uts.yaml';
import ciDeployUtsFeedPolicy from '../../policy/ci-deploy-uts-feed.yaml';
import ciDeployCloudRuntimePolicy from '../../policy/ci-deploy-cloud-runtime.yaml';
import ciDeployCloudPolicy from '../../policy/ci-deploy-cloud.yaml';
import ciDeployFactoryPolicy from '../../policy/ci-deploy-factory.yaml';
import ciDeployKiloBenchPolicy from '../../policy/ci-deploy-kilo-bench.yaml';
import ciHandbookKiloReviewPolicy from '../../policy/ci-handbook-kilo-review.yaml';
import ciHandbookSyncWauzersOwnersPolicy from '../../policy/ci-handbook-sync-wauzers-owners.yaml';
import ciHandbookWeeklyDigestPolicy from '../../policy/ci-handbook-weekly-digest.yaml';
import ciKiloBenchDeepswePolicy from '../../policy/ci-kilo-bench-deepswe.yaml';
import ciKiloBenchEvalPolicy from '../../policy/ci-kilo-bench-eval.yaml';
import ciKiloBenchFrontierPolicy from '../../policy/ci-kilo-bench-frontier.yaml';
import ciKiloBenchSmokePolicy from '../../policy/ci-kilo-bench-smoke.yaml';
import ciKiloAppChangelogHistoryPolicy from '../../policy/ci-kilo-app-changelog-history.yaml';
import ciKiloAppChangelogPrPolicy from '../../policy/ci-kilo-app-changelog-pr.yaml';
import ciKiloAppReleaseNotesPolicy from '../../policy/ci-kilo-app-release-notes.yaml';
import ciKiloAppReleasePolicy from '../../policy/ci-kilo-app-release.yaml';
import ciKiloDesktopBuildPolicy from '../../policy/ci-kilo-desktop-build.yaml';
import ciKiloDesktopReleasePreviewPolicy from '../../policy/ci-kilo-desktop-release-preview.yaml';
import ciKiloDesktopReleaseProductionPolicy from '../../policy/ci-kilo-desktop-release-production.yaml';
import ciKiloDesktopSentryPreviewPolicy from '../../policy/ci-kilo-desktop-sentry-preview.yaml';
import ciKiloDesktopSentryProductionPolicy from '../../policy/ci-kilo-desktop-sentry-production.yaml';
import ciKiloMcpReleasePolicy from '../../policy/ci-kilo-mcp-release.yaml';
import ciMetaJanitorApprovePolicy from '../../policy/ci-meta-janitor-approve.yaml';
import ciProdOperatorReadPolicy from '../../policy/ci-prod-operator-read.yaml';
import ciProdOperatorWritePolicy from '../../policy/ci-prod-operator-write.yaml';
import ciKiloAppReleasePreflightPolicy from '../../policy/ci-kilo-app-release-preflight.yaml';
import ciKilocodeAppKeyPolicy from '../../policy/ci-kilocode-app-key.yaml';
import ciKilocodeAppKeyV2Policy from '../../policy/ci-kilocode-app-key-v2.yaml';
import ciKilocodeCommunityPolicy from '../../policy/ci-kilocode-community.yaml';
import ciKilocodeDocsSyncPolicy from '../../policy/ci-kilocode-docs-sync.yaml';
import ciKilocodeV2PortTrackerPolicy from '../../policy/ci-kilocode-v2-port-tracker.yaml';
import ciKilocodeLandingReviewBotPolicy from '../../policy/ci-kilocode-landing-review-bot.yaml';
import ciKilocodeNotifyPolicy from '../../policy/ci-kilocode-notify.yaml';
import ciKilocodePublishVersionPolicy from '../../policy/ci-kilocode-publish-version.yaml';
import ciKilocodeReleaseJetbrainsPolicy from '../../policy/ci-kilocode-release-jetbrains.yaml';
import ciKilocodeReleaseMacosPolicy from '../../policy/ci-kilocode-release-macos.yaml';
import ciKilocodeReleasePolicy from '../../policy/ci-kilocode-release.yaml';
import ciKilocodeScanNotifyPolicy from '../../policy/ci-kilocode-scan-notify.yaml';
import ciUtsMigratePolicy from '../../policy/ci-uts-migrate.yaml';
import ciVercelPromotePolicy from '../../policy/ci-vercel-promote.yaml';
import cloudAgentNextPolicy from '../../policy/cloud-agent-next.yaml';
import cloudflareGmailPushPolicy from '../../policy/cloudflare-gmail-push.yaml';
import cloudflareScimSyncPolicy from '../../policy/cloudflare-scim-sync.yaml';
import cloudflareSecuritySyncPolicy from '../../policy/cloudflare-security-sync.yaml';
import cloudflareWebhookAgentIngestPolicy from '../../policy/cloudflare-webhook-agent-ingest.yaml';
import containerUsageMeterPolicy from '../../policy/container-usage-meter.yaml';
import eventServicePolicy from '../../policy/event-service.yaml';
import factoryVaultPolicy from '../../policy/factory-vault.yaml';
import factoryPolicy from '../../policy/factory.yaml';
import gitTokenServicePolicy from '../../policy/git-token-service.yaml';
import internalReadProxyPolicy from '../../policy/internal-read-proxy.yaml';
import kiloAiAttributionPolicy from '../../policy/kilo-ai-attribution.yaml';
import kiloChatPolicy from '../../policy/kilo-chat.yaml';
import kiloCodeReviewWorkerPolicy from '../../policy/kilo-code-review-worker.yaml';
import kiloMcpPolicy from '../../policy/kilo-mcp.yaml';
import kiloOpsPolicy from '../../policy/kilo-ops.yaml';
import kiloclawBillingPolicy from '../../policy/kiloclaw-billing.yaml';
import kiloclawInboundEmailPolicy from '../../policy/kiloclaw-inbound-email.yaml';
import kilocodeLandingPolicy from '../../policy/kilocode-landing.yaml';
import kwfDashboardPolicy from '../../policy/kwf-dashboard.yaml';
import kwfDrainPolicy from '../../policy/kwf-drain.yaml';
import kwfDrainWebhookAuditPolicy from '../../policy/kwf-drain-webhook-audit.yaml';
import kwfDrainWebhookIngressPolicy from '../../policy/kwf-drain-webhook-ingress.yaml';
import kwfDrainWebhookPolicy from '../../policy/kwf-drain-webhook.yaml';
import kwfDrainWorkPolicy from '../../policy/kwf-drain-work.yaml';
import kwfForgeRelayPolicy from '../../policy/kwf-forge-relay.yaml';
import kwfJanitorExploitPolicy from '../../policy/kwf-janitor-exploit.yaml';
import kwfJanitorParityPolicy from '../../policy/kwf-janitor-parity.yaml';
import kwfJanitorPolicy from '../../policy/kwf-janitor.yaml';
import kwfJanitorSentryPolicy from '../../policy/kwf-janitor-sentry.yaml';
import kwfPlannerTaskPolicy from '../../policy/kwf-planner-task.yaml';
import kwfReviewPolicy from '../../policy/kwf-review.yaml';
import kwfReviewWorkPolicy from '../../policy/kwf-review-work.yaml';
import latencyIngestPolicy from '../../policy/latency-ingest.yaml';
import communityContributionsDashboardPolicy from '../../policy/community-contributions-dashboard.yaml';
import modelsHealthCheckPolicy from '../../policy/models-health-check.yaml';
import webHealthCheckPolicy from '../../policy/web-health-check.yaml';
import notificationsPolicy from '../../policy/notifications.yaml';
import o11yPolicy from '../../policy/o11y.yaml';
import pagesDevPolicy from '../../policy/pages-dev.yaml';
import securityAutoAnalysisPolicy from '../../policy/security-auto-analysis.yaml';
import sessionIngestPolicy from '../../policy/session-ingest.yaml';
import sessionSyncPolicy from '../../policy/session-sync.yaml';
import usageIngestPolicy from '../../policy/usage-ingest.yaml';
import userDataExportPolicy from '../../policy/user-data-export.yaml';
import utsPolicy from '../../policy/uts.yaml';
import webPolicy from '../../policy/web.yaml';
import { loadPolicies, type PolicyIndex } from './load';

export const POLICY_SOURCES: Record<string, string> = {
  'ai-gateway.yaml': aiGatewayPolicy,
  'audit-relay.yaml': auditRelayPolicy,
  'auto-routing.yaml': autoRoutingPolicy,
  'auto-routing-benchmark.yaml': autoRoutingBenchmarkPolicy,
  'bouncer-watch.yaml': bouncerWatchPolicy,
  'ci-vercel-promote.yaml': ciVercelPromotePolicy,
  'ci-cloud-agent-sentry.yaml': ciCloudAgentSentryPolicy,
  'ci-cloud-catalog-merge.yaml': ciCloudCatalogMergePolicy,
  'ci-cloud-extension-release.yaml': ciCloudExtensionReleasePolicy,
  'ci-community-dashboard-cron.yaml': ciCommunityDashboardCronPolicy,
  'ci-kilo-app-release.yaml': ciKiloAppReleasePolicy,
  'ci-kilo-mcp-release.yaml': ciKiloMcpReleasePolicy,
  'ci-kilo-app-release-preflight.yaml': ciKiloAppReleasePreflightPolicy,
  'ci-kilo-app-release-notes.yaml': ciKiloAppReleaseNotesPolicy,
  'ci-kilo-app-changelog-history.yaml': ciKiloAppChangelogHistoryPolicy,
  'ci-kilo-app-changelog-pr.yaml': ciKiloAppChangelogPrPolicy,
  'ci-meta-janitor-approve.yaml': ciMetaJanitorApprovePolicy,
  'ci-kilo-desktop-build.yaml': ciKiloDesktopBuildPolicy,
  'ci-kilo-desktop-release-preview.yaml': ciKiloDesktopReleasePreviewPolicy,
  'ci-kilo-desktop-release-production.yaml': ciKiloDesktopReleaseProductionPolicy,
  'ci-kilo-desktop-sentry-preview.yaml': ciKiloDesktopSentryPreviewPolicy,
  'ci-kilo-desktop-sentry-production.yaml': ciKiloDesktopSentryProductionPolicy,
  'ci-deploy-bouncer.yaml': ciDeployBouncerPolicy,
  'ci-deploy-cloud.yaml': ciDeployCloudPolicy,
  'ci-deploy-o11y.yaml': ciDeployCloudO11yPolicy,
  'ci-deploy-sts.yaml': ciDeployStsPolicy,
  'ci-deploy-uts.yaml': ciDeployUtsPolicy,
  'ci-deploy-uts-feed.yaml': ciDeployUtsFeedPolicy,
  'ci-deploy-cloud-runtime.yaml': ciDeployCloudRuntimePolicy,
  'ci-deploy-cloud-mcp-catalog.yaml': ciDeployCloudMcpCatalogPolicy,
  'ci-deploy-factory.yaml': ciDeployFactoryPolicy,
  'ci-deploy-kilo-bench.yaml': ciDeployKiloBenchPolicy,
  'ci-handbook-kilo-review.yaml': ciHandbookKiloReviewPolicy,
  'ci-handbook-sync-wauzers-owners.yaml': ciHandbookSyncWauzersOwnersPolicy,
  'ci-handbook-weekly-digest.yaml': ciHandbookWeeklyDigestPolicy,
  'ci-kilo-bench-deepswe.yaml': ciKiloBenchDeepswePolicy,
  'ci-kilo-bench-eval.yaml': ciKiloBenchEvalPolicy,
  'ci-kilo-bench-frontier.yaml': ciKiloBenchFrontierPolicy,
  'ci-kilo-bench-smoke.yaml': ciKiloBenchSmokePolicy,
  'ci-kilocode-app-key.yaml': ciKilocodeAppKeyPolicy,
  'ci-kilocode-app-key-v2.yaml': ciKilocodeAppKeyV2Policy,
  'ci-kilocode-community.yaml': ciKilocodeCommunityPolicy,
  'ci-kilocode-docs-sync.yaml': ciKilocodeDocsSyncPolicy,
  'ci-kilocode-v2-port-tracker.yaml': ciKilocodeV2PortTrackerPolicy,
  'ci-kilocode-landing-review-bot.yaml': ciKilocodeLandingReviewBotPolicy,
  'ci-kilocode-notify.yaml': ciKilocodeNotifyPolicy,
  'ci-kilocode-publish-version.yaml': ciKilocodePublishVersionPolicy,
  'ci-kilocode-release-jetbrains.yaml': ciKilocodeReleaseJetbrainsPolicy,
  'ci-kilocode-release-macos.yaml': ciKilocodeReleaseMacosPolicy,
  'ci-kilocode-release.yaml': ciKilocodeReleasePolicy,
  'ci-kilocode-scan-notify.yaml': ciKilocodeScanNotifyPolicy,
  'ci-uts-migrate.yaml': ciUtsMigratePolicy,
  'cloud-agent-next.yaml': cloudAgentNextPolicy,
  'internal-read-proxy.yaml': internalReadProxyPolicy,
  'cloudflare-gmail-push.yaml': cloudflareGmailPushPolicy,
  'cloudflare-scim-sync.yaml': cloudflareScimSyncPolicy,
  'cloudflare-security-sync.yaml': cloudflareSecuritySyncPolicy,
  'cloudflare-webhook-agent-ingest.yaml': cloudflareWebhookAgentIngestPolicy,
  'container-usage-meter.yaml': containerUsageMeterPolicy,
  'event-service.yaml': eventServicePolicy,
  'factory.yaml': factoryPolicy,
  'factory-vault.yaml': factoryVaultPolicy,
  'git-token-service.yaml': gitTokenServicePolicy,
  'kilo-ai-attribution.yaml': kiloAiAttributionPolicy,
  'kilo-chat.yaml': kiloChatPolicy,
  'kilo-code-review-worker.yaml': kiloCodeReviewWorkerPolicy,
  'kilo-mcp.yaml': kiloMcpPolicy,
  'kilo-ops.yaml': kiloOpsPolicy,
  'kiloclaw-billing.yaml': kiloclawBillingPolicy,
  'kiloclaw-inbound-email.yaml': kiloclawInboundEmailPolicy,
  'kilocode-landing.yaml': kilocodeLandingPolicy,
  'kwf-dashboard.yaml': kwfDashboardPolicy,
  'kwf-drain.yaml': kwfDrainPolicy,
  'kwf-drain-webhook.yaml': kwfDrainWebhookPolicy,
  'kwf-drain-webhook-audit.yaml': kwfDrainWebhookAuditPolicy,
  'kwf-drain-webhook-ingress.yaml': kwfDrainWebhookIngressPolicy,
  'kwf-drain-work.yaml': kwfDrainWorkPolicy,
  'kwf-forge-relay.yaml': kwfForgeRelayPolicy,
  'kwf-janitor.yaml': kwfJanitorPolicy,
  'kwf-janitor-exploit.yaml': kwfJanitorExploitPolicy,
  'kwf-janitor-parity.yaml': kwfJanitorParityPolicy,
  'kwf-janitor-sentry.yaml': kwfJanitorSentryPolicy,
  'kwf-planner-task.yaml': kwfPlannerTaskPolicy,
  'kwf-review.yaml': kwfReviewPolicy,
  'kwf-review-work.yaml': kwfReviewWorkPolicy,
  'latency-ingest.yaml': latencyIngestPolicy,
  'ci-db-migrate-app.yaml': ciDbMigrateAppPolicy,
  'ci-prod-operator-read.yaml': ciProdOperatorReadPolicy,
  'ci-prod-operator-write.yaml': ciProdOperatorWritePolicy,
  'community-contributions-dashboard.yaml': communityContributionsDashboardPolicy,
  'models-health-check.yaml': modelsHealthCheckPolicy,
  'web-health-check.yaml': webHealthCheckPolicy,
  'notifications.yaml': notificationsPolicy,
  'o11y.yaml': o11yPolicy,
  'pages-dev.yaml': pagesDevPolicy,
  'security-auto-analysis.yaml': securityAutoAnalysisPolicy,
  'session-ingest.yaml': sessionIngestPolicy,
  'session-sync.yaml': sessionSyncPolicy,
  'usage-ingest.yaml': usageIngestPolicy,
  'user-data-export.yaml': userDataExportPolicy,
  'uts.yaml': utsPolicy,
  'web.yaml': webPolicy,
};
export const POLICY_FILES = Object.keys(POLICY_SOURCES);

let loaded: PolicyIndex | null = null;

function load(): PolicyIndex {
  loaded ??= loadPolicies(POLICY_SOURCES);
  return loaded;
}

/**
 * Parsed and validated on first use, once per isolate, so a route that reads no policy (the key
 * sets) never parses YAML. An invalid policy file fails every call that reads one; the deploy
 * refuses such a file before upload (`predeploy` in package.json runs
 * test/repo/policy-files.test.ts).
 */
export const policyIndex: PolicyIndex = {
  all: () => load().all(),
  forEnvironment: environment => load().forEnvironment(environment),
  has: workload => load().has(workload),
  get: (environment, workload) => load().get(environment, workload),
  snapshot: environment => load().snapshot(environment),
  aliasApprovals: environment => load().aliasApprovals(environment),
  hash: environment => load().hash(environment),
  workloadHash: (environment, workload) => load().workloadHash(environment, workload),
};
