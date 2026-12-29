/* eslint-disable max-lines -- one module-mock scaffold and the shared test-helpers harness serve the branch-row, connect-card collapse, and connect-card layout-stability suites */
/* oxlint-disable max-lines -- one suite for the repository section: the branch row, Bitbucket restriction, connect-card collapse, one-line connect label, and post-selection compact actions all mount the same section through one hoisted preference mock */
/* eslint-disable max-lines -- the provider connect-card states (branch row, organizations-only note, collapse, post-selection actions) and the open-label line pinning share one module-mock set */
import { act, type TestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { CollapsibleSection } from '@/components/security-agent/collapsible-section';
import {
  branchSelectorProps,
  githubRow,
  gitlabRow,
  group,
  mountSection,
  partialGroup,
  renderedText,
} from './new-session-repository-section.test-helpers';
import {
  getSelectedBranchOverride,
  resetSelectedBranchOverrides,
  setSelectedBranchOverride,
} from './new-session-repository-state';

vi.mock('react-native', () => ({
  ActivityIndicator: 'ActivityIndicator',
  Pressable: 'Pressable',
  View: 'View',
}));
vi.mock('@/components/ui/text', async () => {
  const React = await import('react');
  return { Text: 'Text', TextClassContext: React.createContext<string | undefined>(undefined) };
});
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/icons', () => ({
  AlertCircle: 'AlertCircle',
  ChevronDown: 'ChevronDown',
  ExternalLink: 'ExternalLink',
  FolderGit2: 'FolderGit2',
  GitBranch: 'GitBranch',
  GitPullRequest: 'GitPullRequest',
  Loader2: 'Loader2',
  Lock: 'Lock',
  RefreshCw: 'RefreshCw',
  X: 'X',
}));
vi.mock('@/components/ui/activity-indicator', () => ({ ActivityIndicator: 'ActivityIndicator' }));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/agents/repo-selector', () => ({ RepoSelector: 'RepoSelector' }));
vi.mock('@/components/agents/repository-branch-selector', () => ({
  RepositoryBranchSelector: 'RepositoryBranchSelector',
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({
    destructive: '#B0483A',
    foreground: '#000000',
    mutedForeground: '#777777',
    warn: '#956011',
  }),
}));
vi.mock('@/lib/a11y/motion', () => ({
  useMotionPolicy: () => ({ reducedMotion: false, scrollAnimated: true }),
  selectReducedMotionEntrance: <T>(reducedMotion: boolean, entrance: T) =>
    reducedMotion ? undefined : entrance,
}));
vi.mock('react-native-reanimated', () => ({
  default: { View: 'Animated.View' },
  useSharedValue: (value: unknown) => ({ value }),
  useAnimatedStyle: () => ({}),
  withTiming: (value: number, config: unknown) => ({ value, config }),
  withRepeat: (value: unknown) => value,
  cancelAnimation: () => undefined,
  Easing: { linear: () => undefined },
  FadeIn: { duration: (ms: number) => ({ __fadeIn: ms }) },
  LinearTransition: { duration: (ms: number) => ({ __linearTransition: ms }) },
}));

const collapseState = vi.hoisted(() => ({
  collapsedCtas: [] as string[],
  setConnectCtaCollapsed: vi.fn(),
}));
vi.mock('@/lib/hooks/use-collapsed-connect-ctas-preference', () => ({
  useCollapsedConnectCtas: () => ({
    collapsedCtas: collapseState.collapsedCtas,
    hasLoaded: true,
  }),
  setConnectCtaCollapsed: collapseState.setConnectCtaCollapsed,
}));

// Mutable so each case answers the caller's organization membership role. The
// default is a billing role: every case that predates the restriction keeps
// today's permissive card, and the denial cases lower it explicitly.
const orgState = vi.hoisted(() => ({ role: 'owner' as string | undefined }));
vi.mock('@/lib/hooks/use-organization-queries', () => ({
  useOrgBoundary: (organizationId?: string) => ({
    organizationId,
    role: orgState.role,
    org: organizationId === undefined ? null : { organizationId, organizationName: 'Acme' },
    isResolving: false,
    isError: false,
  }),
}));

/** The rendered Text node holding exactly `copy`, if it is mounted. */
function textNode(renderer: TestRenderer.ReactTestRenderer, copy: string) {
  // The action label is the row's centre-aligned Text; the card headers carry
  // their own title copy, so the centre alignment keeps this lookup on the
  // action regardless of its position in the tree.
  return renderer.root
    .findAllByType('Text' as never)
    .find(
      node =>
        node.children.length === 1 &&
        node.children[0] === copy &&
        String(node.props.className).includes('text-center')
    );
}

/** The headers of the connect cards; the section renders no other pressable. */
function pressables(renderer: TestRenderer.ReactTestRenderer) {
  return renderer.root.findAllByType('Pressable' as never);
}

/** The Text rendering `text`, for the props that decide its layout. */
function labelNode(renderer: TestRenderer.ReactTestRenderer, text: string) {
  return renderer.root.findAllByType('Text' as never).find(node => node.children.includes(text));
}

function connectHeader(renderer: TestRenderer.ReactTestRenderer, title: string) {
  return pressables(renderer).find(node => node.props.accessibilityLabel === title);
}

/** Press the header of the connect card with the given title. */
function pressHeader(renderer: TestRenderer.ReactTestRenderer, title: string): void {
  const header = connectHeader(renderer, title);
  if (!header) {
    throw new Error(`no connect header for ${title}`);
  }
  act(() => {
    (header.props.onPress as () => void)();
  });
}

beforeEach(() => {
  resetSelectedBranchOverrides();
  collapseState.collapsedCtas = [];
  collapseState.setConnectCtaCollapsed.mockClear();
  orgState.role = 'owner';
});

describe('NewSessionRepositorySection repository picker', () => {
  it('renders the picker under the Repository heading when no provider has rows yet', () => {
    // Findings 1 and 2: with both providers settled-empty but no rows, the
    // picker was gated off (`hasRepos || anyLoading`), leaving only the
    // `Repository` heading above the Start session button — a blank void with
    // no control under it. The picker trigger reserves its height and already
    // covers loading, empty and disabled, so it must always render.
    const renderer = mountSection({
      repositories: [],
      groups: [group('github', 'repos'), group('gitlab', 'repos')],
    });

    expect(renderer.root.findAllByType('RepoSelector' as never)).toHaveLength(1);
  });

  it('renders the picker in its loading state while every provider is unsettled', () => {
    const renderer = mountSection({
      repositories: [],
      groups: [group('github', 'loading'), group('gitlab', 'loading')],
    });

    const picker = renderer.root.findAllByType('RepoSelector' as never)[0];
    expect(picker).toBeDefined();
    expect(picker?.props.isLoading).toBe(true);
  });
});

describe('NewSessionRepositorySection branch row', () => {
  it.each([
    ['github:owner/repo', githubRow],
    ['gitlab:owner/repo', gitlabRow],
    ['', null],
  ] as const)('resolves "%s" to its provider-specific branch row', (value, repository) => {
    const renderer = mountSection({ value });

    expect(branchSelectorProps(renderer)?.repository).toEqual(repository);
  });

  it('hands the branch selector the route organization scope', () => {
    const renderer = mountSection({ value: 'github:owner/repo', organizationId: 'org-1' });

    expect(branchSelectorProps(renderer)?.organizationId).toBe('org-1');
  });

  it('keeps a chosen branch when the run target toggle unmounts the section', () => {
    // Toggling the run target to a remote instance unmounts only this section;
    // the branch override belongs to the screen and must survive, otherwise
    // switching back silently reverts to the provider default.
    const renderer = mountSection({ value: 'github:owner/repo' });
    setSelectedBranchOverride(githubRow, 'release/2.0');

    act(() => {
      renderer.unmount();
    });

    expect(getSelectedBranchOverride(githubRow)).toBe('release/2.0');
  });

  it('offers no branch row on the Continue clone entry', () => {
    // The clone submit path has no `upstreamBranch` field, so a branch row
    // there would show a choice the submit silently drops.
    const renderer = mountSection({ value: 'github:owner/repo', isCloneEntry: true });

    expect(renderer.root.findAllByType('RepositoryBranchSelector' as never)).toHaveLength(0);
  });
});

describe('NewSessionRepositorySection Bitbucket connect card', () => {
  it.each(['', 'github:owner/repo', 'gitlab:owner/repo'])(
    'states outright that Bitbucket is organizations-only with selection "%s"',
    value => {
      const renderer = mountSection({
        value,
        groups: [group('github', 'repos'), group('gitlab', 'repos'), group('bitbucket', 'connect')],
      });

      expect(renderedText(renderer)).toContain(
        i18n.t('agentChat.newSession.bitbucketOrganizationsOnly')
      );
    }
  );

  it('leaves the GitHub connect card free of the Bitbucket restriction', () => {
    const renderer = mountSection({
      groups: [group('github', 'connect'), group('gitlab', 'repos')],
    });

    expect(renderedText(renderer)).not.toContain(
      i18n.t('agentChat.newSession.bitbucketOrganizationsOnly')
    );
  });

  it('hides the organizations-only note when the Bitbucket card is collapsed', () => {
    collapseState.collapsedCtas = ['bitbucket'];
    const renderer = mountSection({
      groups: [group('github', 'repos'), group('gitlab', 'repos'), group('bitbucket', 'connect')],
    });

    expect(renderedText(renderer)).not.toContain(
      i18n.t('agentChat.newSession.bitbucketOrganizationsOnly')
    );
    expect(
      connectHeader(renderer, i18n.t('common.connectBitbucket'))?.props.accessibilityState
    ).toEqual({ expanded: false });
  });
});

describe('NewSessionRepositorySection Bitbucket connect authority', () => {
  // The connect action is the centre-aligned label inside the provider's
  // action row (`textNode`), which the card header's copy alone does not match.
  it('names the roles that can connect instead of offering a refused action', () => {
    // Every organization Bitbucket connect takes billing authority, so a member
    // without it gets the restriction instead of a tap that can only end in the
    // server's refusal, and keeps the refresh that asks the provider again once
    // someone else connects it.
    orgState.role = 'member';
    const renderer = mountSection({
      organizationId: 'org-1',
      groups: [group('github', 'repos'), group('bitbucket', 'connect')],
    });

    const text = renderedText(renderer);
    expect(text).toContain(i18n.t('prReview.connect.bitbucketAdminOnlyDescription'));
    expect(text).not.toContain(i18n.t('agentChat.newSession.bitbucketOrganizationsOnly'));
    expect(textNode(renderer, i18n.t('common.connect'))).toBeUndefined();
    // The refresh is the card's only control once the connect action is gone.
    expect(renderer.root.findAllByType('Button' as never)).toHaveLength(1);
    expect(
      renderer.root.findByProps({
        accessibilityLabel: i18n.t('agentChat.newSession.refreshRepositories'),
      })
    ).toBeDefined();
    // The card keeps its header and its collapsible frame: only the action goes.
    expect(connectHeader(renderer, i18n.t('common.connectBitbucket'))).toBeDefined();
    expect(
      connectHeader(renderer, i18n.t('common.connectBitbucket'))?.props.accessibilityState
    ).toEqual({ expanded: true });
  });

  it.each(['admin', 'billing_manager'])('keeps the action for the %s role', role => {
    orgState.role = role;
    const renderer = mountSection({
      organizationId: 'org-1',
      groups: [group('github', 'repos'), group('bitbucket', 'connect')],
    });

    const text = renderedText(renderer);
    expect(text).toContain(i18n.t('agentChat.newSession.bitbucketOrganizationsOnly'));
    expect(text).not.toContain(i18n.t('prReview.connect.bitbucketAdminOnlyDescription'));
    expect(textNode(renderer, i18n.t('common.connect'))).toBeDefined();
    // The one action row carries this provider's connect action and its refresh.
    expect(renderer.root.findAllByType('Button' as never)).toHaveLength(2);
  });

  it('keeps the action while the membership read has not answered', () => {
    // An unresolved role is not a verdict, so the card must not withhold an
    // action the member may hold: it would otherwise offer nothing and then
    // show the action a request later.
    orgState.role = undefined;
    const renderer = mountSection({
      organizationId: 'org-1',
      groups: [group('github', 'repos'), group('bitbucket', 'connect')],
    });

    expect(renderedText(renderer)).toContain(
      i18n.t('agentChat.newSession.bitbucketOrganizationsOnly')
    );
    expect(textNode(renderer, i18n.t('common.connect'))).toBeDefined();
    expect(renderer.root.findAllByType('Button' as never)).toHaveLength(2);
  });

  it('names Bitbucket in the compact row of a member who already selected', () => {
    // This row has no header, so the copy names the provider instead of relying
    // on one, and the refresh stays as the only control.
    orgState.role = 'member';
    const renderer = mountSection({
      value: 'github:owner/repo',
      organizationId: 'org-1',
      groups: [group('github', 'repos'), group('bitbucket', 'connect')],
    });

    const text = renderedText(renderer);
    expect(text).toContain(i18n.t('prReview.connect.bitbucketNotConnectedTitle'));
    expect(text).toContain(i18n.t('prReview.connect.bitbucketAdminOnlyDescription'));
    expect(text).not.toContain(i18n.t('agentChat.newSession.bitbucketOrganizationsOnly'));
    expect(textNode(renderer, i18n.t('common.connect'))).toBeUndefined();
    expect(renderer.root.findAllByType('Button' as never)).toHaveLength(1);
    expect(branchSelectorProps(renderer)?.repository).toEqual(githubRow);
  });

  it('names Bitbucket above the reconnect note in a member compact row', () => {
    // The reconnect sentence's only subject is a pronoun, and this row has no
    // header, so the row states the provider name on the line above it.
    orgState.role = 'member';
    const renderer = mountSection({
      value: 'github:owner/repo',
      organizationId: 'org-1',
      groups: [
        group('github', 'repos'),
        { key: 'bitbucket', status: 'connect', rowsUnlisted: true, repositories: [] },
      ],
    });

    const text = renderedText(renderer);
    expect(text).toContain(i18n.t('prReview.connect.reconnectTitleBitbucket'));
    expect(text).toContain(i18n.t('prReview.connect.reconnectAdminOnlyDescription'));
    expect(text).not.toContain(i18n.t('prReview.connect.bitbucketNotConnectedTitle'));
    expect(textNode(renderer, i18n.t('common.connect'))).toBeUndefined();
    expect(renderer.root.findAllByType('Button' as never)).toHaveLength(1);
  });

  it('leaves the other providers actionable for a member', () => {
    orgState.role = 'member';
    const renderer = mountSection({
      organizationId: 'org-1',
      groups: [group('github', 'connect'), group('gitlab', 'connect')],
    });

    expect(textNode(renderer, i18n.t('agentChat.newSession.openGithub'))).toBeDefined();
    expect(textNode(renderer, i18n.t('agentChat.newSession.openGitlab'))).toBeDefined();
    // One action row per provider, each carrying its connect action and a
    // refresh.
    expect(renderer.root.findAllByType('Button' as never)).toHaveLength(4);
    expect(renderedText(renderer)).not.toContain(
      i18n.t('prReview.connect.bitbucketAdminOnlyDescription')
    );
  });

  it('asks a member to reconnect a connected workspace instead of connecting it', () => {
    // `not_connected`, `workspace_selection_required`, `reconnect_required` and
    // `insufficient_permissions` all map to `connect`, but only the first is a
    // first connect: the other three are a connected workspace whose answer
    // still needs a selection or fresh credentials, which `rowsUnlisted`
    // reports. The note must ask for the reconnect the sheet itself offers.
    orgState.role = 'member';
    const renderer = mountSection({
      organizationId: 'org-1',
      groups: [
        group('github', 'repos'),
        { key: 'bitbucket', status: 'connect', rowsUnlisted: true, repositories: [] },
      ],
    });

    const text = renderedText(renderer);
    expect(text).toContain(i18n.t('prReview.connect.reconnectAdminOnlyDescription'));
    expect(text).toContain(i18n.t('prReview.connect.reconnectTitleBitbucket'));
    // The header agrees with the note rather than announcing a first connect.
    expect(
      connectHeader(renderer, i18n.t('prReview.connect.reconnectTitleBitbucket'))
    ).toBeDefined();
    expect(text).not.toContain(i18n.t('common.connectBitbucket'));
    expect(connectHeader(renderer, i18n.t('common.connectBitbucket'))).toBeUndefined();
    expect(text).not.toContain(i18n.t('prReview.connect.bitbucketAdminOnlyDescription'));
    // No action the server would refuse, and no first-connect copy either.
    expect(textNode(renderer, i18n.t('common.connect'))).toBeUndefined();
    expect(renderer.root.findAllByType('Button' as never)).toHaveLength(1);
    expect(
      renderer.root.findByProps({
        accessibilityLabel: i18n.t('agentChat.newSession.refreshRepositories'),
      })
    ).toBeDefined();
  });

  it('keeps the organizations-only note and action for an admin in that state', () => {
    // A billing role can reconnect it, so the card keeps its action and the
    // note that explains why Bitbucket connects for an organization, exactly as
    // in the first-connect state.
    orgState.role = 'admin';
    const renderer = mountSection({
      organizationId: 'org-1',
      groups: [
        group('github', 'repos'),
        { key: 'bitbucket', status: 'connect', rowsUnlisted: true, repositories: [] },
      ],
    });

    const text = renderedText(renderer);
    expect(text).toContain(i18n.t('agentChat.newSession.bitbucketOrganizationsOnly'));
    expect(textNode(renderer, i18n.t('common.connect'))).toBeDefined();
    expect(renderer.root.findAllByType('Button' as never)).toHaveLength(2);
  });

  it('keeps the connect card title for an owner who still cannot select rows', () => {
    // The reconnect header names a step the reader cannot take, so the
    // card keeps its first-connect header beside the ask instead.
    orgState.role = 'owner';
    const renderer = mountSection({
      organizationId: 'org-1',
      groups: [
        group('github', 'repos'),
        { key: 'bitbucket', status: 'connect', rowsUnlisted: true, repositories: [] },
      ],
    });

    const text = renderedText(renderer);
    expect(text).toContain(i18n.t('agentChat.newSession.bitbucketOrganizationsOnly'));
    expect(textNode(renderer, i18n.t('common.connect'))).toBeDefined();
    expect(renderer.root.findAllByType('Button' as never)).toHaveLength(2);
  });
});

describe('NewSessionRepositorySection connect card open action', () => {
  afterEach(async () => {
    await i18n.changeLanguage('en');
  });

  it('gives every provider open label the row width and pins it to one line', () => {
    const renderer = mountSection({
      // Bitbucket offers its action only in an organization scope with a
      // billing role, so this case mounts one; the default role covers the
      // authority.
      organizationId: 'org-1',
      groups: [
        group('github', 'connect'),
        group('gitlab', 'connect'),
        group('bitbucket', 'connect'),
      ],
    });

    // The icon and the label sit on the row's centre as one group, so the
    // label only shrinks: the button owns the remaining width. `numberOfLines`
    // pins the single line. Bitbucket's action reads the bare "Connect" verb
    // while its card header keeps the "Connect Bitbucket" title.
    for (const copy of [
      i18n.t('agentChat.newSession.openGithub'),
      i18n.t('agentChat.newSession.openGitlab'),
      i18n.t('common.connect'),
    ]) {
      const label = textNode(renderer, copy);
      expect(label, copy).toBeDefined();
      expect(label?.props.className, copy).toContain('shrink');
      expect(label?.props.className, copy).toContain('text-center');
      expect(label?.props.numberOfLines, copy).toBe(1);
    }
  });

  it('keeps the provider open control busy while its connect flow runs', () => {
    // The connect flow's first step is a network round trip (GitHub mints an
    // install state before the browser opens), so the open control shows the
    // flow running from the tap. Without it the tap reads as inert for the whole
    // round trip, which is also what lets a second tap start a second flow.
    const renderer = mountSection({
      groups: [group('github', 'connect'), group('gitlab', 'connect')],
      connectingProvider: 'github',
    });

    // The open button carries its label as child text, so it is found by the
    // label it renders.
    const openButton = (copy: string) =>
      renderer.root
        .findAllByType('Button' as never)
        .find(node =>
          node.findAllByType('Text' as never).some(text => text.props.children === copy)
        );

    const githubOpen = openButton(i18n.t('agentChat.newSession.openGithub'));
    const gitlabOpen = openButton(i18n.t('agentChat.newSession.openGitlab'));

    expect(githubOpen?.props.disabled).toBe(true);
    expect(githubOpen?.props.loading).toBe(true);
    // A provider whose flow is not running keeps its normal enabled control.
    expect(gitlabOpen?.props.disabled).toBe(false);
    expect(gitlabOpen?.props.loading).toBe(false);
  });

  it('names the Bitbucket open action with the catalog phrase in Hindi and Arabic', async () => {
    // A sentence joiner split the name where the language puts the brand first
    // (Hindi) or uses a sentence stop (Arabic), so the accessible name is the
    // catalog's own phrase while the visible label stays the bare verb.
    for (const tag of ['hi', 'ar']) {
      await i18n.changeLanguage(tag); // eslint-disable-line no-await-in-loop -- one catalog at a time mirrors the runtime switch
      const t = i18n.getFixedT(tag);
      const renderer = mountSection({
        groups: [group('github', 'repos'), group('gitlab', 'repos'), group('bitbucket', 'connect')],
      });

      const openButton = renderer.root
        .findAllByType('Button' as never)
        .find(node =>
          node
            .findAllByType('Text' as never)
            .some(text => text.props.children === t('common.connect'))
        );

      expect(openButton?.props.accessibilityLabel, tag).toBe(t('common.connectBitbucket'));
      expect(textNode(renderer, t('common.connect')), tag).toBeDefined();
    }
  });

  it('offers no open label on the connected-empty card', () => {
    // The connected-empty card replaces the open action with its guidance, so
    // it must leave no empty gap where the button used to be.
    const renderer = mountSection({ groups: [group('gitlab', 'connected-empty')] });

    expect(renderedText(renderer)).toContain(i18n.t('agentChat.newSession.gitlabConnected'));
    expect(labelNode(renderer, i18n.t('agentChat.newSession.openGitlab'))).toBeUndefined();
  });
});

describe('NewSessionRepositorySection connect card collapse', () => {
  const bothConnect = [group('github', 'connect'), group('gitlab', 'connect')];

  it('paints every connect card expanded when nothing is persisted as collapsed', () => {
    const renderer = mountSection({ groups: bothConnect });

    const text = renderedText(renderer);
    expect(text).toContain(i18n.t('agentChat.newSession.connectGithubDescription'));
    expect(text).toContain(i18n.t('agentChat.newSession.connectGitlabDescription'));
    expect(
      connectHeader(renderer, i18n.t('common.connectGithub'))?.props.accessibilityState
    ).toEqual({ expanded: true });
    expect(
      connectHeader(renderer, i18n.t('common.connectGitlab'))?.props.accessibilityState
    ).toEqual({ expanded: true });
  });

  it('collapses only the persisted provider and leaves the others expanded', () => {
    collapseState.collapsedCtas = ['github'];
    const renderer = mountSection({ groups: bothConnect });

    const text = renderedText(renderer);
    // Collapsed means reduced, not deleted: the title row stays.
    expect(text).toContain(i18n.t('common.connectGithub'));
    expect(text).not.toContain(i18n.t('agentChat.newSession.connectGithubDescription'));
    expect(text).not.toContain(i18n.t('agentChat.newSession.openGithub'));
    expect(text).toContain(i18n.t('agentChat.newSession.connectGitlabDescription'));

    expect(
      connectHeader(renderer, i18n.t('common.connectGithub'))?.props.accessibilityState
    ).toEqual({ expanded: false });
    expect(
      connectHeader(renderer, i18n.t('common.connectGitlab'))?.props.accessibilityState
    ).toEqual({ expanded: true });
  });

  it.each([false, true])('toggles the persisted collapse state from %s', collapsed => {
    collapseState.collapsedCtas = collapsed ? ['github'] : [];
    const renderer = mountSection({ groups: [group('github', 'connect')] });

    pressHeader(renderer, i18n.t('common.connectGithub'));

    expect(collapseState.setConnectCtaCollapsed).toHaveBeenCalledWith('github', !collapsed);
  });

  it('renders no card until the region settles but mounts the branch selector hidden', () => {
    // The form paints the rows below the section on this same signal, so an
    // unsettled region must contribute no height at all. The branch selector
    // still mounts hidden so its branch query starts in parallel.
    const unsettled = mountSection({
      settled: false,
      value: 'github:owner/repo',
      groups: [group('github', 'loading')],
      repositories: [],
    });

    const text = renderedText(unsettled);
    expect(text).not.toContain(i18n.t('common.connectGithub'));
    expect(text).not.toContain(i18n.t('agentChat.newSession.connectGithubDescription'));
    expect(pressables(unsettled)).toHaveLength(0);
    expect(branchSelectorProps(unsettled)?.visible).toBe(false);
    expect(branchSelectorProps(unsettled)?.repository).toEqual({
      platform: 'github',
      fullName: 'owner/repo',
      isPrivate: false,
    });

    // The same groups paint the card and the branch row once the region has
    // settled.
    const settled = mountSection({
      groups: [group('github', 'connect')],
      value: 'github:owner/repo',
    });

    expect(renderedText(settled)).toContain(i18n.t('common.connectGithub'));
    expect(branchSelectorProps(settled)?.visible).toBe(true);
    expect(branchSelectorProps(settled)?.repository).toEqual(githubRow);
  });

  it('does not synthesize a preliminary Bitbucket repository while unsettled', () => {
    const renderer = mountSection({
      settled: false,
      value: 'bitbucket:team/repo',
      groups: [group('bitbucket', 'loading')],
      repositories: [],
    });

    expect(branchSelectorProps(renderer)?.repository).toBeNull();
  });

  it('synthesizes a canonical provider selection while loading only within its scope', () => {
    const github = mountSection({
      settled: false,
      value: 'github:owner/repo',
      groups: [group('github', 'loading')],
      repositories: [],
    });
    expect(branchSelectorProps(github)?.repository).toEqual({
      platform: 'github',
      fullName: 'owner/repo',
      isPrivate: false,
    });

    const bitbucket = mountSection({
      settled: false,
      value: 'bitbucket:team/repo',
      groups: [group('bitbucket', 'loading')],
      repositories: [],
      organizationId: 'org-1',
    });
    expect(branchSelectorProps(bitbucket)?.repository).toEqual({
      platform: 'bitbucket',
      fullName: 'team/repo',
      isPrivate: false,
    });

    const unknown = mountSection({
      settled: false,
      value: 'gitea:owner/repo',
      groups: [group('github', 'loading')],
      repositories: [],
    });
    expect(branchSelectorProps(unknown)?.repository).toBeNull();
  });

  it.each([
    { groups: [group('github', 'repos')] },
    { groups: [group('github', 'repos'), group('gitlab', 'repos')] },
  ])('renders no connect card when every provider has repositories: $groups', options => {
    const renderer = mountSection(options);

    expect(renderedText(renderer)).not.toContain(i18n.t('common.connectGithub'));
    expect(pressables(renderer)).toHaveLength(0);
  });
});

describe('NewSessionRepositorySection connect card layout stability', () => {
  // The branch row mounts above the connect card's slot as soon as a repository
  // is chosen, so the card must not carry a layout transition: Reanimated would
  // paint it at its pre-change position, covering the row and leaving an empty
  // gap below. Its content still fades in.
  it('leaves the layout transition off the connect card and keeps the content fade', () => {
    const renderer = mountSection({
      groups: [group('github', 'repos'), group('gitlab', 'connect')],
    });

    // The section opts out of the layout transition at its own disclosure; the
    // shared section owns the surface, so the caller only passes the flag.
    const sections = renderer.root.findAll(
      node => node.type === CollapsibleSection && node.props.animateLayout === false
    );
    expect(sections).toHaveLength(1);

    const transitionViews = renderer.root.findAll(node => node.type === ('Animated.View' as never));
    expect(transitionViews.length).toBeGreaterThan(0);
    for (const view of transitionViews) {
      expect(view.props.layout).toBeUndefined();
    }

    const content = renderer.root.find(
      node => node.type === ('Animated.View' as never) && node.props.entering !== undefined
    );
    expect(content.props.entering).toEqual({ __fadeIn: 150 });
  });
});

describe('NewSessionRepositorySection connect button label', () => {
  it('keeps the connect action label on a single line inside the full-width button', () => {
    // The button owns the row's remaining width and centres the glyph and the
    // label as one group, so the label only shrinks; the pin keeps it
    // single-line on a narrow button.
    const renderer = mountSection({ groups: [group('gitlab', 'connect')] });

    const label = labelNode(renderer, i18n.t('agentChat.newSession.openGitlab'));

    expect(label?.props.numberOfLines).toBe(1);
    expect(String(label?.props.className)).toContain('shrink');
    expect(String(label?.props.className)).toContain('text-center');
  });
});

describe('NewSessionRepositorySection connect cards after selection', () => {
  it.each([
    ['github', 'Github', gitlabRow],
    ['gitlab', 'Gitlab', githubRow],
    ['bitbucket', 'Bitbucket', githubRow],
  ] as const)('keeps compact %s actions without expanded instructions', (platform, copy, row) => {
    const onConnect = vi.fn(() => undefined);
    const onRefreshRepos = vi.fn(() => undefined);
    collapseState.collapsedCtas = [platform];
    setSelectedBranchOverride(row, 'release/2.0');
    const renderer = mountSection({
      value: `${row.platform}:${row.fullName}`,
      groups: [group(row.platform, 'repos'), group(platform, 'connect')],
      organizationId: 'org-1',
      onConnect,
      onRefreshRepos,
    });

    const text = renderedText(renderer);
    expect(text).toContain(i18n.t(`common.connect${copy}`));
    expect(text).not.toContain(i18n.t(`agentChat.newSession.connect${copy}Description`));
    expect(text.includes(i18n.t('agentChat.newSession.bitbucketOrganizationsOnly'))).toBe(
      platform === 'bitbucket'
    );
    expect(pressables(renderer)).toHaveLength(0);
    const connect = renderer.root.findAllByType('Button' as never)[0];
    if (!connect) {
      throw new Error('no connect action');
    }
    const refresh = renderer.root.findByProps({
      accessibilityLabel: i18n.t('agentChat.newSession.refreshRepositories'),
    });
    expect(refresh.props.disabled).toBe(false);
    act(() => {
      (connect.props.onPress as () => void)();
      (refresh.props.onPress as () => void)();
    });
    expect(onConnect).toHaveBeenCalledWith(platform);
    expect(onRefreshRepos).toHaveBeenCalledOnce();
    expect(branchSelectorProps(renderer)?.repository).toEqual(row);
    expect(getSelectedBranchOverride(row)).toBe('release/2.0');
  });

  it('keeps one inline wait in the disabled refresh action', () => {
    const renderer = mountSection({
      value: 'github:owner/repo',
      groups: [group('github', 'repos'), group('gitlab', 'connect')],
      isRetrying: true,
    });
    expect(
      renderer.root.findByProps({
        accessibilityLabel: i18n.t('agentChat.newSession.refreshRepositories'),
      }).props.disabled
    ).toBe(true);
    expect(renderer.root.findAllByType('ActivityIndicator' as never)).toHaveLength(1);
    expect(branchSelectorProps(renderer)?.repository).toEqual(githubRow);
  });

  it('keeps a retryable provider error recoverable after selection', () => {
    const onRefreshRepos = vi.fn(() => undefined);
    const renderer = mountSection({
      value: 'github:owner/repo',
      groups: [group('github', 'repos'), group('gitlab', 'error')],
      onRefreshRepos,
    });
    const error = renderer.root.findByType('QueryError' as never);
    expect(error.props.title).toBe(i18n.t('agentChat.newSession.couldNotLoadGitlabRepositories'));
    // The error row's action is the provider-list refresh, so it carries that
    // name rather than the generic "Retry" (scenario e7: the digest must show
    // the 'Refresh repositories' control on the error row).
    expect(error.props.retryLabel).toBe(i18n.t('agentChat.newSession.refreshRepositories'));
    act(() => {
      (error.props.onRetry as () => void)();
    });
    expect(onRefreshRepos).toHaveBeenCalledOnce();
    expect(branchSelectorProps(renderer)?.repository).toEqual(githubRow);
  });

  it('keeps connected-empty guidance and refresh after selection', () => {
    const onRefreshRepos = vi.fn(() => undefined);
    const renderer = mountSection({
      value: 'github:owner/repo',
      groups: [group('github', 'repos'), group('gitlab', 'connected-empty')],
      onRefreshRepos,
    });
    expect(renderedText(renderer)).toContain(
      i18n.t('agentChat.newSession.noRepositoriesVisibleGitlab')
    );
    const refresh = renderer.root.findByProps({
      accessibilityLabel: i18n.t('agentChat.newSession.refreshRepositories'),
    });
    act(() => {
      (refresh.props.onPress as () => void)();
    });
    expect(onRefreshRepos).toHaveBeenCalledOnce();
  });

  it('keeps the connect prompt while no repository is selected', () => {
    const renderer = mountSection({
      value: '',
      groups: [group('github', 'repos'), group('gitlab', 'connect')],
    });

    expect(renderedText(renderer)).toContain(
      i18n.t('agentChat.newSession.connectGitlabDescription')
    );
  });
});

describe('NewSessionRepositorySection unavailable provider', () => {
  it('asks for the reconnect step instead of connecting the provider again', () => {
    const onConnect = vi.fn(() => undefined);
    const onRefreshRepos = vi.fn(() => undefined);
    const renderer = mountSection({
      groups: [group('github', 'unavailable'), group('gitlab', 'repos')],
      onConnect,
      onRefreshRepos,
    });

    const text = renderedText(renderer);
    expect(text).toContain(i18n.t('agentChat.newSession.githubNeedsAttention'));
    expect(text).toContain(i18n.t('agentChat.newSession.githubNeedsAttentionDescription'));
    expect(text).not.toContain(i18n.t('common.connectGithub'));

    const open = labelNode(renderer, i18n.t('agentChat.newSession.openGithub'));
    expect(open).toBeDefined();
    // The card carries exactly two actions: the provider open label and the
    // list refresh. Both must reach the section's own callbacks.
    const actions = renderer.root
      .findAllByType('Button' as never)
      .map(node => node.props.onPress as () => void);
    expect(actions).toHaveLength(2);
    act(() => {
      for (const onPress of actions) {
        onPress();
      }
    });
    expect(onConnect).toHaveBeenCalledWith('github');
    expect(onRefreshRepos).toHaveBeenCalledOnce();
  });

  it('renders no unavailable card for a provider that cannot report the state', () => {
    const renderer = mountSection({
      groups: [group('github', 'repos'), group('gitlab', 'unavailable')],
    });

    expect(renderedText(renderer)).not.toContain(
      i18n.t('agentChat.newSession.githubNeedsAttention')
    );
  });
});

describe('NewSessionRepositorySection partial list', () => {
  it('keeps the rows and offers a refresh when the provider answered with a subset', () => {
    const onRefreshRepos = vi.fn(() => undefined);
    const renderer = mountSection({
      groups: [partialGroup('github'), group('gitlab', 'repos')],
      onRefreshRepos,
    });

    expect(renderedText(renderer)).toContain(i18n.t('agentChat.newSession.partialRepositories'));
    const refresh = renderer.root.findByProps({
      accessibilityLabel: i18n.t('agentChat.newSession.refreshRepositories'),
    });
    act(() => {
      (refresh.props.onPress as () => void)();
    });
    expect(onRefreshRepos).toHaveBeenCalledOnce();
  });

  it('renders no partial notice for a complete provider list', () => {
    const renderer = mountSection({
      groups: [group('github', 'repos', [githubRow]), group('gitlab', 'repos')],
    });

    expect(renderedText(renderer)).not.toContain(
      i18n.t('agentChat.newSession.partialRepositories')
    );
  });
});

describe('NewSessionRepositorySection stacked target', () => {
  const stacked = {
    repository: 'parent-owner/parent-repo',
    branch: 'feat/parent',
    prNumber: 42,
    status: 'ready' as const,
    onRemove: vi.fn(() => undefined),
    onRetry: vi.fn(() => undefined),
  };

  it('locks the repository and replaces the picker, branch row and connect cards', () => {
    const onRemove = vi.fn(() => undefined);
    const renderer = mountSection({
      groups: [group('github', 'connect')],
      stacked: { ...stacked, onRemove },
    });

    expect(renderedText(renderer)).toContain('parent-owner/parent-repo');
    expect(renderedText(renderer)).toContain('feat/parent');
    expect(renderedText(renderer)).toContain(i18n.t('agentChat.newSession.stackedOn'));
    expect(renderer.root.findAllByType('RepoSelector' as never)).toHaveLength(0);
    expect(renderer.root.findAllByType('RepositoryBranchSelector' as never)).toHaveLength(0);
    expect(renderedText(renderer)).not.toContain(i18n.t('common.connectGithub'));

    const remove = renderer.root.findByProps({
      accessibilityLabel: i18n.t('agentChat.newSession.removeStackedWorkspace'),
    });
    act(() => {
      (remove.props.onPress as () => void)();
    });
    expect(onRemove).toHaveBeenCalledOnce();
  });

  it.each([
    ['loading', 'loading', i18n.t('agentChat.newSession.stackedPreflightLoading')],
    [
      'unpushed',
      'unpushed',
      i18n.t('agentChat.newSession.stackedPreflightUnpushed', { branch: 'feat/parent' }),
    ],
  ] as const)('renders the %s preflight state', (_label, status, expectedCopy) => {
    const renderer = mountSection({ stacked: { ...stacked, status } });

    expect(renderedText(renderer)).toContain(expectedCopy);
  });

  it('offers Retry and Remove exits when the preflight fails', () => {
    const onRetry = vi.fn(() => undefined);
    const onRemove = vi.fn(() => undefined);
    const renderer = mountSection({
      stacked: {
        ...stacked,
        status: 'error',
        errorMessage: 'That workspace is no longer available to stack on.',
        onRetry,
        onRemove,
      },
    });

    expect(renderedText(renderer)).toContain('That workspace is no longer available to stack on.');
    const retry = renderer.root
      .findAllByType('Button' as never)
      .find(node => node.props.accessibilityLabel === i18n.t('common.retry'));
    expect(retry).toBeDefined();
    const retryOnPress = retry?.props.onPress as (() => void) | undefined;
    expect(retryOnPress).toBeDefined();
    act(() => {
      retryOnPress?.();
    });
    expect(onRetry).toHaveBeenCalledOnce();
    const remove = renderer.root.findByProps({
      accessibilityLabel: i18n.t('agentChat.newSession.removeStackedWorkspace'),
    });
    act(() => {
      (remove.props.onPress as () => void)();
    });
    expect(onRemove).toHaveBeenCalledOnce();
  });
});
