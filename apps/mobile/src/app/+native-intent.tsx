/* eslint-disable max-lines -- the dense dev-only redirect map keeps every fixture link in one resolver. */
import { getShareExtensionKey } from 'expo-share-intent';

import { agentChatPickerFixtureRoute } from '@/lib/agent-chat-picker-fixture';
import { handleAppActionPath } from '@/lib/app-actions/action-url-handler';
import { takeMobileUtsRedirect } from '@/lib/auth/uts-browser';
import { takeRemoteMcpRedirect } from '@/lib/chat/remote-mcp-oauth-browser';
import { contextPickerFixtureRoute } from '@/lib/context-picker-fixture';
import { redirectSystemPath as mapWebPath } from '@/lib/deep-link-handler';
import { designGateFixtureRoute } from '@/lib/design-gate-fixture-route';
import { applyForceStatePath } from '@/lib/force-state-fixture';
import { handleGlanceableFixturePath } from '@/lib/glanceable/fixture-harness';
import { handleHomeFixturePath } from '@/lib/home-fixture';
import { handleSshFixturePath } from '@/lib/ssh/fixture';
import { instancePickerFixtureRoute } from '@/lib/instance-picker-fixture';
import { handleLockedKeychainFixturePath } from '@/lib/locked-keychain-fixture';
import { loginFixtureRoute } from '@/lib/login-fixture';
import { modelPickerFixtureRoute } from '@/lib/model-picker-fixture';
import { handleOrganizationInviteMemberFixturePath } from '@/lib/organization-invite-member-fixture';
import { nativeRemoteFixtureRoute } from '@/lib/native-remote-fixture';
import { handlePrReviewCopyFixturePath } from '@/lib/pr-review/pr-review-copy-fixture-route';
import { handlePrReviewInstanceFixturePath } from '@/lib/pr-review/pr-review-instance-fixture';
import { profilePickerFixtureRoute } from '@/lib/profile-picker-fixture';
import { queryClient } from '@/lib/query-client';
import { handleRenderRecoveryFixturePath } from '@/lib/render-recovery-fixture';
import { securityAgentSingleRouteFixtureRoute } from '@/lib/security-agent-single-route-fixture';

/** Forward a fixture deep link's raw query string onto its screen route. */
function withForwardedQuery(path: string, query: string | undefined): string {
  return query === undefined ? path : `${path}${query}`;
}

// Composes the native-intent concerns in order: the share-extension check
// returns early before web-path mapping (a share URL is never a web route), then
// an app-action URL is handled by its own contract, and only what neither owns
// reaches the universal-link mapper. Every handled or ignored link returns
// falsy (`deep-link-handler.ts`); a truthy return re-dispatches the linking
// resolver.
export function redirectSystemPath({
  path,
  initial,
}: {
  path: string;
  initial: boolean;
}): string | null {
  if (takeMobileUtsRedirect(path)) {
    return initial ? '/' : null;
  }
  let shareKey: string | null = null;
  try {
    shareKey = getShareExtensionKey();
  } catch {
    shareKey = null;
  }
  if (shareKey && path.includes(`dataUrl=${shareKey}`)) {
    // Cold start: boot the app normally. Warm: stay exactly where the user is.
    return initial ? '/' : null;
  }
  // The Android remote MCP sign-in ends on `kiloapp:///remote-mcp?code=…`, which
  // is the waiting sign-in's answer and not a screen.
  if (takeRemoteMcpRedirect(path)) {
    return initial ? '/' : null;
  }
  // Dev-only glanceable fixture links (`kiloapp:///dev/glanceable-fixture/<name>`).
  if (__DEV__ && handleGlanceableFixturePath(path)) {
    return null;
  }
  // Dev-only native-remote transcript fixtures (`kiloapp:///dev/native-remote-
  // fixture/reconnecting|gaps`): the handler records the state and returns the
  // demo route, so the resolver lands on the screen with the fixture active.
  const nativeRemoteFixture = nativeRemoteFixtureRoute(path);
  if (nativeRemoteFixture) {
    return nativeRemoteFixture;
  }
  // Dev-only Home fixture links (`kiloapp:///dev/home-fixture/<name>`).
  if (__DEV__ && handleHomeFixturePath(path)) {
    return null;
  }
  // Dev-only SSH fixture links (`kiloapp:///dev/ssh-fixture/<name>`).
  if (__DEV__ && handleSshFixturePath(path)) {
    return null;
  }
  // Dev-only locked-keychain links (`kiloapp:///dev/locked-keychain/<name>`).
  if (__DEV__ && handleLockedKeychainFixturePath(path)) {
    return null;
  }
  if (__DEV__) {
    // Dev-only forced data state
    // (`kiloapp:///dev/force-state/<mode|clear>?next=<url-encoded app link>`):
    // the mode is set, then `next` resolves exactly as that link would alone.
    const forcedNext = applyForceStatePath(path, queryClient);
    if (forcedNext !== undefined) {
      return forcedNext === null ? null : redirectSystemPath({ path: forcedNext, initial });
    }
  }
  if (__DEV__) {
    // Dev-only link that opens the connect gate's GitLab-instance state the way
    // the paste flow reaches it: a provider route carrying the paste's
    // `?instance=` hint. The handler navigates itself, so this returns falsy —
    // never a route, which the resolver would re-dispatch.
    if (handlePrReviewInstanceFixturePath(path)) {
      return null;
    }
    // Dev-only Run on sheet, opened with the bridge the composer writes
    // (`dev/instance-picker-fixture/<state>` under the development scheme).
    const instancePickerRoute = instancePickerFixtureRoute(path);
    if (instancePickerRoute) {
      return instancePickerRoute;
    }
    // Dev-only branch, folder, mode and repository sheets, opened with the
    // bridge the composer writes (`dev/<picker>-picker-fixture/<state>`).
    const agentChatPickerRoute = agentChatPickerFixtureRoute(path);
    // eslint-disable-next-line curly -- keep the dev redirect dense within the file's line budget
    if (agentChatPickerRoute) return agentChatPickerRoute;
    // Dev-only sign-in states (`dev/login-fixture/<state>`): a screen of its own
    // that writes the resumed sign-in record before the sign-in screen mounts.
    const loginFixture = loginFixtureRoute(path);
    // eslint-disable-next-line curly -- keep the dev redirect dense within the file's line budget
    if (loginFixture) return loginFixture;
    // Dev-only Sign-in methods states (`dev/login-methods-fixture/<state>`).
    const loginMethodsFixture =
      /(?:^|\/)dev\/login-methods-fixture\/(happy|empty)\/?(?:[?#].*)?$/.exec(path);
    if (loginMethodsFixture) {
      return `/(auth)/login-methods-fixture?state=${loginMethodsFixture[1]}`;
    }
    // Dev-only installed GitHub App management row
    // (`kiloapp:///dev/integrations-github-manage-fixture`).
    const githubManageFixture = /(?:^|\/)dev\/integrations-github-manage-fixture\/?(\?.*)?$/.exec(
      path
    );
    if (githubManageFixture) {
      return withForwardedQuery(
        '/(auth)/integrations-github-manage-fixture',
        githubManageFixture[1]
      );
    }
    // Dev-only chat conversation in a fixed state (`dev/chat-fixture/<state>`).
    const chatFixture = /(?:^|\/)dev\/chat-fixture\/([a-z]+)\/?(?:[?#].*)?$/.exec(path);
    if (chatFixture) {
      return `/(app)/chat-fixture?state=${chatFixture[1]}`;
    }
    // Dev-only: open a Security Agent screen as its group's only route
    // (`kiloapp:///dev/security-agent-single-route-fixture/<scope>/<route…>`).
    const singleRouteFixture = securityAgentSingleRouteFixtureRoute(path);
    if (singleRouteFixture) {
      return singleRouteFixture;
    }
    const reviewEntryFixture = /(?:^|\/)dev\/pr-review-entry-fixture\/?(\?.*)?$/.exec(path);
    if (reviewEntryFixture) {
      return withForwardedQuery('/(app)/pr-review-entry-fixture', reviewEntryFixture[1]);
    }
    // Dev-only link that opens a PR-review copy surface the way the entry
    // screen's own navigation does: the app's link scheme, then the dev
    // PR-review copy fixture prefix and the surface name.
    // The handler navigates itself, so this returns falsy — never a route,
    // which the resolver would re-dispatch and race against a reset to Home.
    if (handlePrReviewCopyFixturePath(path)) {
      return null;
    }
    // Dev-only account picker sheet, opened with the bridge Home's header
    // writes (`dev/context-picker-fixture`) so the sheet renders its accounts
    // instead of the "Options expired" shell a bare route link produces.
    const contextPickerFixture = contextPickerFixtureRoute(path);
    if (contextPickerFixture) {
      return contextPickerFixture;
    }
    if (/(?:^|\/)dev\/button-label-fixture\/?(?:[?#].*)?$/.test(path)) {
      return '/button-label-fixture';
    }
    // The fixture reads `lang` and `rows` from the query, so it forwards them:
    // a Hindi inspection is the default and another catalog is one link away.
    const sessionRowFixture = /(?:^|\/)dev\/session-row-fixture\/?(\?.*)?$/.exec(path);
    if (sessionRowFixture) {
      return withForwardedQuery('/(auth)/session-row-fixture', sessionRowFixture[1]);
    }
    // Dev-only chat failure copy for every stable on-device refusal reason. The
    // state is the link's last segment, so it is forwarded as the route's
    // `state` param; the fixture falls back to `all` for a name it does not know.
    const localFailureCopyFixture =
      /(?:^|\/)dev\/local-failure-copy-fixture\/([a-z][a-z-]*)\/?$/.exec(path);
    if (localFailureCopyFixture) {
      return `/(app)/local-failure-copy-fixture?state=${localFailureCopyFixture[1]}`;
    }
    // Dev-only GGUF row: the retrying line and the plain downloading line together.
    if (/(?:^|\/)dev\/gguf-retry-fixture\/?(?:[?#].*)?$/.test(path)) {
      return '/(app)/gguf-retry-fixture';
    }
    if (/(?:^|\/)dev\/system-search-unresolved-fixture\/?(?:[?#].*)?$/.test(path)) {
      return '/(app)/system-search-unresolved-fixture';
    }
    if (/(?:^|\/)dev\/save-profile-sheet-fixture\/?(?:[?#].*)?$/.test(path)) {
      return '/(app)/save-profile-sheet-fixture';
    }
    if (/(?:^|\/)dev\/mcp-form-sheet-fixture\/?(?:[?#].*)?$/.test(path)) {
      return '/(app)/mcp-form-sheet-fixture';
    }
    if (/(?:^|\/)dev\/account-picker-sheet-fixture\/?(?:[?#].*)?$/.test(path)) {
      return '/(app)/account-picker-sheet-fixture';
    }
    if (/(?:^|\/)dev\/transcript-style-fixture\/?(?:[?#].*)?$/.test(path)) {
      return '/(auth)/transcript-style-fixture';
    }
    const partDetailFixture = /(?:^|\/)dev\/part-detail-transition-fixture\/?(\?.*)?$/.exec(path);
    if (partDetailFixture) {
      return withForwardedQuery('/(auth)/part-detail-transition-fixture', partDetailFixture[1]);
    }
    if (/(?:^|\/)dev\/attachment-chip-fixture\/?(?:[?#].*)?$/.test(path)) {
      return '/(app)/attachment-chip-fixture';
    }
    // Dev-only header geometry fixture: a centered title against each trailing
    // variant the plan names (`?variant=cluster|back-only|no-back`, default
    // cluster), so the emulator probe can measure all three from one link.
    const headerBalanceFixture = /(?:^|\/)dev\/header-balance-fixture\/?(\?.*)?$/.exec(path);
    if (headerBalanceFixture) {
      return withForwardedQuery('/(app)/header-balance-fixture', headerBalanceFixture[1]);
    }
    if (/(?:^|\/)dev\/preparation-copy-fixture\/?(?:[?#].*)?$/.test(path)) {
      return '/(app)/preparation-copy-fixture';
    }
    // Dev-only plan refusal at the new-session composer. The optional query
    // picks the reader's state (`?billing=1` is the role that may change the
    // plan), so it is forwarded.
    const planRefusalFixture = /(?:^|\/)dev\/new-session-plan-refusal-fixture\/?(\?.*)?$/.exec(
      path
    );
    if (planRefusalFixture) {
      return withForwardedQuery('/(app)/new-session-plan-refusal-fixture', planRefusalFixture[1]);
    }
    // Dev-only plan refusal on the low-balance alert sheet's form. The same
    // optional query picks the reader's state (`?billing=1` is the role that
    // may change the plan), so it is forwarded the same way.
    const lowBalanceRefusalFixture =
      /(?:^|\/)dev\/low-balance-alert-refusal-fixture\/?(\?.*)?$/.exec(path);
    if (lowBalanceRefusalFixture) {
      return withForwardedQuery(
        '/(app)/low-balance-alert-refusal-fixture',
        lowBalanceRefusalFixture[1]
      );
    }
    if (/(?:^|\/)dev\/transcript-failure-fixture\/?(?:[?#].*)?$/.test(path)) {
      return '/(app)/transcript-failure-fixture';
    }
    if (/(?:^|\/)dev\/transcript-terminal-failure-fixture\/?(?:[?#].*)?$/.test(path)) {
      return '/(app)/transcript-terminal-failure-fixture';
    }
    if (/(?:^|\/)dev\/transcript-credits-failure-fixture\/?(?:[?#].*)?$/.test(path)) {
      return '/(app)/transcript-credits-failure-fixture';
    }
    if (/(?:^|\/)dev\/transcript-readonly-failure-fixture\/?(?:[?#].*)?$/.test(path)) {
      return '/(app)/transcript-readonly-failure-fixture';
    }
    if (/(?:^|\/)dev\/transcript-execution-failure-fixture\/?(?:[?#].*)?$/.test(path)) {
      return '/(app)/transcript-execution-failure-fixture';
    }
    if (/(?:^|\/)dev\/transcript-preparation-failure-fixture\/?(?:[?#].*)?$/.test(path)) {
      return '/(app)/transcript-preparation-failure-fixture';
    }
    if (/(?:^|\/)dev\/transcript-undelivered-fixture\/?(?:[?#].*)?$/.test(path)) {
      return '/(app)/transcript-undelivered-fixture';
    }
    // Dev-only agent chat screen with its composer, for the design gate: a live
    // session never holds still long enough for a cell to bracket it. The
    // optional query selects the fixture's still state, so it is forwarded.
    const agentChatFixture = /(?:^|\/)dev\/agent-chat-fixture\/?(\?.*)?$/.exec(path);
    if (agentChatFixture) {
      return withForwardedQuery('/(app)/agent-chat-fixture', agentChatFixture[1]);
    }
    // Dev-only auth transition: the real sign-in screen, mounted inside the
    // signed-in app, so sign-in can be exercised while an account is active.
    if (/(?:^|\/)dev\/auth-switch-fixture\/?(?:[?#].*)?$/.test(path)) {
      return '/(app)/auth-switch-fixture';
    }
    // Dev-only render-recovery faults: `kiloapp:///dev/render-recovery-fixture/<name>`
    // arms one and opens the fixture route, or clears it without navigating.
    const renderRecoveryFixture = handleRenderRecoveryFixturePath(path);
    if (renderRecoveryFixture !== undefined) {
      return renderRecoveryFixture;
    }
    if (/(?:^|\/)dev\/question-card-fixture\/?(?:[?#].*)?$/.test(path)) {
      return '/(auth)/question-card-fixture';
    }
    // Dev-only destructive settings confirmation: the screen that runs the
    // agent's `settings_set` call, so the confirm can be driven without a chat.
    if (/(?:^|\/)dev\/settings-confirm-fixture\/?(?:[?#].*)?$/.test(path)) {
      return '/(auth)/settings-confirm-fixture';
    }
    const reauthorizeFixtureMatch =
      /(?:^|\/)dev\/security-agent-reauthorize-fixture\/?(\?.*)?$/.exec(path);
    if (reauthorizeFixtureMatch) {
      // Keep the optional `?lang=` that the fixture reads to choose its capture language.
      return withForwardedQuery(
        '/(auth)/security-agent-reauthorize-fixture',
        reauthorizeFixtureMatch[1]
      );
    }
    const fixtureRoute = modelPickerFixtureRoute(path);
    if (fixtureRoute) {
      return fixtureRoute;
    }
    // Dev-only organization invoices screen against fixed Stripe answers
    // (`dev/organization-invoices-fixture/<listed|empty|error>`): the list is a
    // Stripe read a local stack cannot serve, so every capture state routes
    // here. A link without a state opens the listed page.
    const organizationInvoicesFixture =
      /(?:^|\/)dev\/organization-invoices-fixture(?:\/(listed|empty|error))?\/?(?:[?#].*)?$/.exec(
        path
      );
    if (organizationInvoicesFixture) {
      const state = organizationInvoicesFixture[1] ?? 'listed';
      return `/(app)/(tabs)/(3_profile)/organization/invoices-fixture?state=${state}`;
    }
    // Dev-only personal invoices screen against fixed Stripe answers
    // (`dev/personal-invoices-fixture/<listed|empty|error>`): the personal list
    // is a Stripe read a local stack cannot serve, so every capture state routes
    // here.
    const personalInvoicesFixture =
      /(?:^|\/)dev\/personal-invoices-fixture\/(listed|empty|error)\/?$/.exec(path);
    if (personalInvoicesFixture) {
      return `/(app)/(tabs)/(3_profile)/personal-invoices-fixture?state=${personalInvoicesFixture[1]}`;
    }
    // Dev-only invite sheet: it navigates itself, so this returns falsy.
    if (handleOrganizationInviteMemberFixturePath(path)) {
      return null;
    }
    // Dev-only profile picker sheet, reached through the development fixture path.
    const profilePickerRoute = profilePickerFixtureRoute(path);
    if (profilePickerRoute) {
      return profilePickerRoute;
    }
    // Dev-only Buy credits rows against fixed store answers
    // (`dev/credits-pack-prices-fixture/<priced|partly-priced|priced-expiring|completing|unresolved|legacy-unresolved|refused-unresolved|waiting|pending|failed>`).
    const creditsPackPrices =
      /(?:^|\/)dev\/credits-pack-prices-fixture\/(priced|partly-priced|priced-expiring|completing|unresolved|legacy-unresolved|refused-unresolved|waiting|pending|failed)\/?$/.exec(
        path
      );
    if (creditsPackPrices) {
      return `/(app)/credits-pack-prices-fixture?state=${creditsPackPrices[1]}`;
    }
    // Dev-only compute charges states (`kiloapp:///dev/compute-charges-fixture?state=happy`
    // or `.../compute-charges-fixture/<state>`): the fixture renders each fixed
    // answer state without a backend.
    const computeChargesFixture =
      /(?:^|\/)dev\/compute-charges-fixture(?:\/([a-z][a-z-]*))?\/?(?:\?([^#]*))?(?:#.*)?$/.exec(
        path
      );
    if (computeChargesFixture) {
      const state = computeChargesFixture[1];
      const query = computeChargesFixture[2];
      if (state !== undefined) {
        return `/(auth)/compute-charges-fixture?state=${state}`;
      }
      return `/(auth)/compute-charges-fixture${query ? `?${query}` : ''}`;
    }
    // Dev-only session compute states (`kiloapp:///dev/session-compute-fixture?state=no-usage`,
    // plus `no-charge`, `charged`, `charged-with-uncharged` and `error`): the
    // fixture renders each fixed state without a backend.
    const sessionCompute = /(?:^|\/)dev\/session-compute-fixture(\?.*)?$/.exec(path);
    // eslint-disable-next-line curly -- keep the dev redirect dense within the file's line budget
    if (sessionCompute) {
      return withForwardedQuery('/(auth)/session-compute-fixture', sessionCompute[1]);
    }
    // Dev-only subagent callback card states
    // (`kiloapp:///dev/child-session-callback-fixture/<state>`): the fixture
    // renders the completed, failed, or interrupted card without a backend.
    const childSessionCallbackFixture =
      /(?:^|\/)dev\/child-session-callback-fixture(?:\/(completed|failed|interrupted))?\/?(?:\?([^#]*))?(?:#.*)?$/.exec(
        path
      );
    if (childSessionCallbackFixture) {
      const state = childSessionCallbackFixture[1];
      const query = childSessionCallbackFixture[2];
      if (state !== undefined) {
        return `/(auth)/child-session-callback-fixture?state=${state}`;
      }
      return `/(auth)/child-session-callback-fixture${query ? `?${query}` : ''}`;
    }
    // Dev-only Coding Plans list states (`kiloapp:///dev/coding-plans-fixture?state=happy`
    // or `.../coding-plans-fixture/<state>`): the fixture renders each fixed answer state.
    const codingPlansFixture =
      /(?:^|\/)dev\/coding-plans-fixture(?:\/(happy|empty|loading|error))?\/?(?:\?([^#]*))?(?:#.*)?$/.exec(
        path
      );
    if (codingPlansFixture) {
      const state = codingPlansFixture[1];
      const query = codingPlansFixture[2];
      if (state !== undefined) {
        return `/(auth)/coding-plans-fixture?state=${state}`;
      }
      return `/(auth)/coding-plans-fixture${query ? `?${query}` : ''}`;
    }
    // Dev-only Coding Plan detail states (`kiloapp:///dev/coding-plan-detail-fixture/<state>`):
    // the fixture renders each fixed detail state, including the cancel confirmation sheet.
    const codingPlanDetailFixture =
      /(?:^|\/)dev\/coding-plan-detail-fixture(?:\/(happy|confirm|canceling|loading|error|empty))?\/?(?:\?([^#]*))?(?:#.*)?$/.exec(
        path
      );
    if (codingPlanDetailFixture) {
      const state = codingPlanDetailFixture[1];
      const query = codingPlanDetailFixture[2];
      if (state !== undefined) {
        return `/(auth)/coding-plan-detail-fixture?state=${state}`;
      }
      return `/(auth)/coding-plan-detail-fixture${query ? `?${query}` : ''}`;
    }
    // Dev-only usage dimension filters (`kiloapp:///dev/usage-filters-fixture/<state>`):
    // each link opens the filtered bar or one filter-sheet data state.
    const usageFiltersFixture =
      /(?:^|\/)dev\/usage-filters-fixture\/(filtered|sheet-happy|sheet-empty|sheet-loading|sheet-error)\/?$/.exec(
        path
      );
    if (usageFiltersFixture) {
      return `/(auth)/usage-filters-fixture?state=${usageFiltersFixture[1]}`;
    }
    // Dev-only provider list filter states
    // (`kiloapp:///dev/provider-filters-fixture/<state>`): each link opens the
    // Providers tab fixture or one provider-filter-sheet data state.
    const providerFiltersFixture =
      /(?:^|\/)dev\/provider-filters-fixture\/(happy|empty|sheet-happy|sheet-loading|sheet-error)\/?$/.exec(
        path
      );
    if (providerFiltersFixture) {
      return `/(auth)/provider-filters-fixture?state=${providerFiltersFixture[1]}`;
    }
    // Dev-only usage breakdown states (`kiloapp:///dev/usage-breakdown-fixture/<state>`):
    // each link opens one fixed table state without a backend.
    const usageBreakdown =
      /(?:^|\/)dev\/usage-breakdown-fixture\/(happy|org|empty|loading|error)\/?$/.exec(path);
    // eslint-disable-next-line curly -- keep the dev redirect dense within the file's line budget
    if (usageBreakdown) return `/(auth)/usage-breakdown-fixture?state=${usageBreakdown[1]}`;
    // Dev-only personal request log states
    // (`kiloapp:///dev/request-logs-fixture/<state>`): each link opens one fixed
    // state of the personal Request logs screen without a backend.
    const requestLogsFixture =
      /(?:^|\/)dev\/request-logs-fixture\/(happy|detail|empty|loading|error|terminal-error|permission)\/?$/.exec(
        path
      );
    // eslint-disable-next-line curly -- keep the dev redirect dense within the file's line budget
    if (requestLogsFixture) return `/(auth)/request-logs-fixture?state=${requestLogsFixture[1]}`;
    // Dev-only usage breakdown section states (`kiloapp:///dev/usage-breakdowns-fixture/<state>`):
    // each link opens one fixed ranked-breakdown state without a backend.
    const usageBreakdowns =
      /(?:^|\/)dev\/usage-breakdowns-fixture\/(happy|loading|empty|error)\/?$/.exec(path);
    // eslint-disable-next-line curly -- keep the dev redirect dense within the file's line budget
    if (usageBreakdowns) return `/(auth)/usage-breakdowns-fixture?state=${usageBreakdowns[1]}`;
    // Dev-only provider details sheet states
    // (`kiloapp:///dev/org-provider-details-fixture/<state>`).
    const orgProviderDetailsFixture =
      /(?:^|\/)dev\/org-provider-details-fixture\/(happy|byok-only|loading|empty|error)\/?$/.exec(
        path
      );
    // eslint-disable-next-line curly -- keep the dev redirect dense within the file's line budget
    if (orgProviderDetailsFixture) {
      return `/(auth)/org-provider-details-fixture?state=${orgProviderDetailsFixture[1]}`;
    }
    // Dev-only Code Reviewer auto-resolve preference states
    // (`kiloapp:///dev/code-reviewer-auto-resolve-fixture/<state>`).
    const codeReviewerAutoResolveFixture =
      /(?:^|\/)dev\/code-reviewer-auto-resolve-fixture\/([^/?#]+)\/?$/.exec(path);
    if (codeReviewerAutoResolveFixture) {
      return `/(auth)/code-reviewer-auto-resolve-fixture?state=${codeReviewerAutoResolveFixture[1]}`;
    }
    // Dev-only code review transcript attempt picker states
    // (`kiloapp:///dev/code-review-attempt-picker-fixture/<state>`).
    const codeReviewAttemptPickerFixture =
      /(?:^|\/)dev\/code-review-attempt-picker-fixture\/([^/?#]+)\/?$/.exec(path);
    if (codeReviewAttemptPickerFixture) {
      return `/(auth)/code-review-attempt-picker-fixture?state=${codeReviewAttemptPickerFixture[1]}`;
    }
    // Dev-only Review Detail reconnect recovery states
    // (`kiloapp:///dev/review-detail-reconnect-fixture/<state>`).
    const reviewDetailReconnectFixture =
      /(?:^|\/)dev\/review-detail-reconnect-fixture\/(permitted|read-only)\/?$/.exec(path);
    if (reviewDetailReconnectFixture) {
      return `/(auth)/review-detail-reconnect-fixture?state=${reviewDetailReconnectFixture[1]}`;
    }
    // Dev-only Code Reviewer compute allocation states
    // (`kiloapp:///dev/code-reviewer-compute-fixture/<state>`).
    const codeReviewerComputeFixture =
      /(?:^|\/)dev\/code-reviewer-compute-fixture\/([^/?#]+)\/?$/.exec(path);
    if (codeReviewerComputeFixture) {
      return `/(auth)/code-reviewer-compute-fixture?state=${codeReviewerComputeFixture[1]}`;
    }
    // Dev-only Code Reviewer excluded base branches states
    // (`kiloapp:///dev/code-reviewer-excluded-branches-fixture/<state>`).
    const codeReviewerExcludedBranchesFixture =
      /(?:^|\/)dev\/code-reviewer-excluded-branches-fixture\/([^/?#]+)\/?$/.exec(path);
    if (codeReviewerExcludedBranchesFixture) {
      return `/(auth)/code-reviewer-excluded-branches-fixture?state=${codeReviewerExcludedBranchesFixture[1]}`;
    }
    // Dev-only Code Reviewer compute notice states.
    const codeReviewerComputeNoticeFixture =
      /(?:^|\/)dev\/code-reviewer-compute-notice-fixture\/([^/?#]+)\/?$/.exec(path);
    if (codeReviewerComputeNoticeFixture) {
      return `/(auth)/code-reviewer-compute-notice-fixture?state=${codeReviewerComputeNoticeFixture[1]}`;
    }
    // Dev-only Code Reviewer GitLab partial-enable skipped-repository states
    // (`kiloapp:///dev/code-reviewer-gitlab-skipped-fixture/<state>`).
    const codeReviewerGitLabSkippedFixture =
      /(?:^|\/)dev\/code-reviewer-gitlab-skipped-fixture\/([^/?#]+)\/?$/.exec(path);
    if (codeReviewerGitLabSkippedFixture) {
      return `/(auth)/code-reviewer-gitlab-skipped-fixture?state=${codeReviewerGitLabSkippedFixture[1]}`;
    }
    // Dev-only BYOK catalog mode states
    // (`kiloapp:///dev/byok-catalog-mode-fixture/<state>`).
    const byokCatalogModeFixture =
      /(?:^|\/)dev\/byok-catalog-mode-fixture\/(off|on|org-off|org-on|org-read-only)\/?$/.exec(
        path
      );
    if (byokCatalogModeFixture) {
      return `/(auth)/byok-catalog-mode-fixture?state=${byokCatalogModeFixture[1]}`;
    }
    // Dev-only organization modes fixture states
    // (`kiloapp:///dev/org-modes-fixture/<state>`).
    const orgModesFixture = /(?:^|\/)dev\/org-modes-fixture\/([^/?#]+)\/?$/.exec(path);
    if (orgModesFixture) {
      return `/(auth)/org-modes-fixture?state=${orgModesFixture[1]}`;
    }
    // Dev-only organization Gateways tab states
    // (`kiloapp:///dev/providers-gateways-fixture/<state>`).
    const providersGatewaysFixture = /(?:^|\/)dev\/providers-gateways-fixture\/([^/?#]+)\/?$/.exec(
      path
    );
    if (providersGatewaysFixture) {
      return `/(auth)/providers-gateways-fixture?state=${providersGatewaysFixture[1]}`;
    }
    // Dev-only Bitbucket OAuth workspace-selection and recovery states
    // (`kiloapp:///dev/bitbucket-oauth-fixture/<state>`).
    const bitbucketOAuthFixture = /(?:^|\/)dev\/bitbucket-oauth-fixture\/([^/?#]+)\/?$/.exec(path);
    if (bitbucketOAuthFixture) {
      return `/(auth)/bitbucket-oauth-fixture?state=${bitbucketOAuthFixture[1]}`;
    }
    // Dev-only BYOK priority states
    // (`kiloapp:///dev/byok-priority-fixture/<state>`).
    const byokPriorityFixture =
      /(?:^|\/)dev\/byok-priority-fixture\/(personal|org-read-only|org-billing-manager|single)\/?$/.exec(
        path
      );
    if (byokPriorityFixture) {
      return `/(auth)/byok-priority-fixture?state=${byokPriorityFixture[1]}`;
    }
    // Dev-only new-session eligibility states
    // (`kiloapp:///dev/new-session-eligibility-fixture/<state>`).
    const newSessionEligibilityFixture =
      /(?:^|\/)dev\/new-session-eligibility-fixture\/(limited|limited-free|eligible|remote)\/?$/.exec(
        path
      );
    if (newSessionEligibilityFixture) {
      return `/(auth)/new-session-eligibility-fixture?state=${newSessionEligibilityFixture[1]}`;
    }
    // Dev-only runtime continuation card states
    // (`kiloapp:///dev/runtime-continuation-fixture/<state>`).
    const runtimeContinuationFixture =
      /(?:^|\/)dev\/runtime-continuation-fixture\/(interrupted|restarted|output-limit)\/?$/.exec(
        path
      );
    if (runtimeContinuationFixture) {
      return `/(auth)/runtime-continuation-fixture?state=${runtimeContinuationFixture[1]}`;
    }
    // Dev-only trigger skip-if-running states
    // (`kiloapp:///dev/trigger-skip-if-running-fixture/<state>`): each link
    // opens the signed-out trigger form fixture in that state.
    const triggerSkipIfRunningFixture =
      /(?:^|\/)dev\/trigger-skip-if-running-fixture\/(webhook-off|webhook-on|scheduled-on|edit-on)\/?$/.exec(
        path
      );
    if (triggerSkipIfRunningFixture) {
      return `/(auth)/trigger-skip-if-running-fixture?state=${triggerSkipIfRunningFixture[1]}`;
    }
    // Dev-only trigger sandbox selector states
    // (`kiloapp:///dev/trigger-sandbox-fixture/<state>`).
    const triggerSandboxFixture =
      /(?:^|\/)dev\/trigger-sandbox-fixture\/(automatic|selected|sheet|unavailable|error)\/?$/.exec(
        path
      );
    if (triggerSandboxFixture) {
      return `/(auth)/trigger-sandbox-fixture?state=${triggerSandboxFixture[1]}`;
    }
    // Dev-only design-gate fixture states (`dev/usage-scope-fixture/<state>`,
    // `dev/org-auto-routing-fixture/<state>`,
    // `dev/org-modes-fixture/<state>`,
    // `dev/byok-kilo-credits-fallback-fixture/<state>`,
    // `dev/code-reviewer-auto-resolve-fixture/<state>`,
    // `dev/providers-gateways-fixture/<state>` and
    // `dev/runtime-continuation-fixture/<state>`).
    const designGateFixture = designGateFixtureRoute(path);
    // eslint-disable-next-line curly -- keep the dev redirect dense within the file's line budget
    if (designGateFixture) return designGateFixture;
    // Dev-only Enterprise feature adoption states
    // (`kiloapp:///dev/feature-adoption-fixture/<state>`).
    const featureAdoptionFixture =
      /(?:^|\/)dev\/feature-adoption-fixture\/(loading|empty|error|happy)\/?$/.exec(path);
    if (featureAdoptionFixture) {
      return `/(auth)/feature-adoption-fixture?state=${featureAdoptionFixture[1]}`;
    }
    // Dev-only Session Changes review verification states
    // (`kiloapp:///dev/session-changes-review-fixture/<state>`).
    const sessionChangesReviewFixture =
      /(?:^|\/)dev\/session-changes-review-fixture\/(happy|verifying|unapplied|unverified)\/?$/.exec(
        path
      );
    if (sessionChangesReviewFixture) {
      return `/(auth)/session-changes-review-fixture?state=${sessionChangesReviewFixture[1]}`;
    }
    // Dev-only Kilo Pass subscription states (`kiloapp:///dev/kilo-pass-fixture/<state>`):
    // each link opens one fixed screen state without a backend.
    const kiloPassFixture =
      /(?:^|\/)dev\/kilo-pass-fixture\/(active|ended|empty|loading|error)\/?$/.exec(path);
    // eslint-disable-next-line curly -- keep the dev redirect dense within the file's line budget
    if (kiloPassFixture) return `/(auth)/kilo-pass-fixture?state=${kiloPassFixture[1]}`;
    // Dev-only Kilo Pass referral reward states
    // (`kiloapp:///dev/kilo-pass-referrals-fixture/<state>`).
    const kiloPassReferralsFixture =
      /(?:^|\/)dev\/kilo-pass-referrals-fixture\/(happy|capped|empty|loading|error)\/?$/.exec(path);
    // eslint-disable-next-line curly -- keep the dev redirect dense within the file's line budget
    if (kiloPassReferralsFixture) {
      return `/(auth)/kilo-pass-referrals-fixture?state=${kiloPassReferralsFixture[1]}`;
    }
    const patFixture = /(?:^|\/)dev\/personal-access-tokens-fixture\/?(?:[?#].*)?$/.test(path);
    // eslint-disable-next-line curly -- keep the dev redirect dense within the file's line budget
    if (patFixture) return '/(auth)/personal-access-tokens-fixture';
    const memberChildOrgsFixture =
      /(?:^|\/)dev\/member-child-orgs-fixture\/(happy|empty|loading|error)\/?$/.exec(path);
    // eslint-disable-next-line curly -- keep the dev redirect dense within the file's line budget
    if (memberChildOrgsFixture) {
      return `/(auth)/member-child-orgs-fixture?state=${memberChildOrgsFixture[1]}`;
    }
    // Dev-only environments list states (`kiloapp:///dev/environments-fixture?state=happy`
    // or `.../environments-fixture/<state>`): each link opens one fixed state without a backend.
    const environmentsFixture =
      /(?:^|\/)dev\/environments-fixture(?:\/(happy|empty|loading|error))?\/?(?:\?([^#]*))?(?:#.*)?$/.exec(
        path
      );
    if (environmentsFixture) {
      const state = environmentsFixture[1];
      const query = environmentsFixture[2];
      if (state !== undefined) {
        return `/(auth)/environments-fixture?state=${state}`;
      }
      return `/(auth)/environments-fixture${query ? `?${query}` : ''}`;
    }
    // eslint-disable-next-line curly -- keep the dev redirect dense within the file's line budget
    if (/(?:^|\/)dev\/support-fixture\/?(?:[?#].*)?$/.test(path)) return '/(auth)/support-fixture';
    // Dev-only GitHub identity hint states under the repository field.
    const githubIdentityHintFixture = /(?:^|\/)dev\/github-identity-hint-fixture\/?(\?.*)?$/.exec(
      path
    );
    if (githubIdentityHintFixture) {
      return withForwardedQuery(
        '/(auth)/github-identity-hint-fixture',
        githubIdentityHintFixture[1]
      );
    }
  }
  if (handleAppActionPath({ path, initial })) {
    return null;
  }
  return mapWebPath({ path, initial });
}
