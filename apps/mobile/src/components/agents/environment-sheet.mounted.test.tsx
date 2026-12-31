import { afterEach, describe, expect, it, vi } from 'vitest';

import { TestRenderer } from '@/test/renderer';
import { i18n } from '@/i18n';
import { ROW_TARGET_CLASS } from '@/lib/a11y/tap-target';
import { type EnvironmentBuildStatusRow } from '@/lib/cloud-environments/environment-build-copy';
import { type EnvironmentSummaryRow } from '@/lib/cloud-environments/environment-selection';

import { EnvironmentSheet } from './environment-sheet';

vi.mock('react-native', () => ({
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  View: 'View',
  useWindowDimensions: () => ({ height: 800, width: 400 }),
}));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock('@/components/ui/sheet', () => ({ Sheet: 'Sheet' }));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/icons', () => ({ Check: 'Check' }));
vi.mock('@/components/ui/directional-icons', () => ({
  DirectionalChevronRight: 'DirectionalChevronRight',
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ foreground: '#000', mutedForeground: '#666' }),
}));
// The build view owns its own reads and mutations, which its suite covers; this
// sheet suite asserts the navigation between the two views it holds.
vi.mock('./environment-build-detail', () => ({ EnvironmentBuildDetail: 'EnvironmentBuildDetail' }));

const ENVIRONMENT: EnvironmentSummaryRow = {
  id: 'env-1',
  name: 'Mobile parity lab',
  createdAt: '2026-01-01 00:00:00+00',
  updatedAt: '2026-01-01 00:00:00+00',
  plainVarCount: 0,
  secretCount: 0,
  commandCount: 1,
  configurationRevision: 1,
  sandboxAllocation: null,
  repositories: [{ platform: 'github', repoFullName: 'picker-lab/private-repo' }],
};

const OTHER_ENVIRONMENT: EnvironmentSummaryRow = {
  ...ENVIRONMENT,
  id: 'env-2',
  name: 'Broken build lab',
};

let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;

afterEach(() => {
  renderer?.unmount();
  renderer = undefined;
});

function renderSheet(
  overrides: {
    selectedEnvironmentId?: string | null;
    buildStatusFor?: (environmentId: string) => EnvironmentBuildStatusRow | undefined;
    buildStatusFailedFor?: (environmentId: string) => boolean;
  } = {}
) {
  const onChoose = vi.fn<(environmentId: string) => void>();
  const onClose = vi.fn<() => void>();
  const element = (
    <EnvironmentSheet
      visible
      onClose={onClose}
      environments={[ENVIRONMENT, OTHER_ENVIRONMENT]}
      selectedEnvironmentId={overrides.selectedEnvironmentId ?? ENVIRONMENT.id}
      repositoryLabel="picker-lab/private-repo"
      organizationId={undefined}
      buildStatusFor={overrides.buildStatusFor ?? (() => undefined)}
      buildStatusFailedFor={overrides.buildStatusFailedFor ?? (() => false)}
      onRetryBuildStatus={vi.fn<() => void>()}
      onChoose={onChoose}
    />
  );
  TestRenderer.act(() => {
    if (renderer) {
      renderer.update(element);
    } else {
      renderer = TestRenderer.create(element);
    }
  });
  if (!renderer) {
    throw new Error('Environment sheet did not mount');
  }
  return { root: renderer.root, onChoose, onClose };
}

function headers(root: TestRenderer.ReactTestInstance) {
  return root.findAllByType('SheetHeader');
}

function buildDetail(root: TestRenderer.ReactTestInstance) {
  return root.findAllByType('EnvironmentBuildDetail')[0] ?? null;
}

function rowPressable(root: TestRenderer.ReactTestInstance, name: string) {
  const [node] = root.findAll(
    candidate =>
      (candidate.type as string) === 'Pressable' &&
      candidate.props.accessibilityLabel === name &&
      candidate.props.accessibilityRole === 'button'
  );
  if (!node) {
    throw new Error(`The row for ${name} did not render a pressable`);
  }
  return node;
}

function pressBuildDetails(root: TestRenderer.ReactTestInstance, environmentId: string) {
  const buildPressables = root.findAll(
    candidate =>
      (candidate.type as string) === 'Pressable' &&
      candidate.props.accessibilityLabel === i18n.t('agentChat.environment.buildDetails')
  );
  const index = environmentId === ENVIRONMENT.id ? 0 : 1;
  const node = buildPressables[index];
  if (!node) {
    throw new Error(`The build control for ${environmentId} did not render`);
  }
  TestRenderer.act(() => {
    (node.props.onPress as () => void)();
  });
}

function renderedTexts(root: TestRenderer.ReactTestInstance): string[] {
  return root
    .findAll(node => (node.type as string) === 'Text')
    .flatMap(node => node.children.filter((child): child is string => typeof child === 'string'));
}

describe('EnvironmentSheet', () => {
  it('says a failed build-status read could not load instead of unknown', () => {
    const { root } = renderSheet({
      buildStatusFailedFor: environmentId => environmentId === OTHER_ENVIRONMENT.id,
    });
    const values = renderedTexts(root);

    expect(values).toContain(i18n.t('agentChat.environment.couldNotLoadBuild'));
    expect(values).not.toContain(i18n.t('common.unknown'));
  });

  it('shows a retained build status when its refresh fails', () => {
    const { root } = renderSheet({
      buildStatusFor: environmentId =>
        environmentId === OTHER_ENVIRONMENT.id
          ? {
              environmentId,
              supported: true,
              unsupportedReason: null,
              configurationRevision: 1,
              activeBuild: null,
              latestBuild: null,
              published: null,
              automaticBackoff: null,
              sessionPreparationBudgetMs: 600_000,
            }
          : undefined,
      buildStatusFailedFor: environmentId => environmentId === OTHER_ENVIRONMENT.id,
    });
    const values = renderedTexts(root);

    expect(values).toContain(i18n.t('agentChat.environment.buildNotBuilt'));
    expect(values).not.toContain(i18n.t('agentChat.environment.couldNotLoadBuild'));
  });

  it('chooses only from a list row press, and closes with it', () => {
    const { root, onChoose, onClose } = renderSheet();

    TestRenderer.act(() => {
      (rowPressable(root, OTHER_ENVIRONMENT.name).props.onPress as () => void)();
    });

    expect(onChoose).toHaveBeenCalledTimes(1);
    expect(onChoose).toHaveBeenCalledWith(OTHER_ENVIRONMENT.id);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('gives the build control the row frame a control-size audit reads', () => {
    const { root } = renderSheet();

    for (const node of root.findAll(
      candidate =>
        (candidate.type as string) === 'Pressable' &&
        candidate.props.accessibilityLabel === i18n.t('agentChat.environment.buildDetails')
    )) {
      // The build control's own rect is what Android's control-size audit
      // measures, and `hitSlop` does not move it. Its `py-3` frame plus one
      // text line measured 35 dp on the emulator, under the 44 dp target.
      expect(String(node.props.className).split(' ')).toContain(ROW_TARGET_CLASS);
    }
  });

  it('closes on Done in the build view without changing the pick', () => {
    const { root, onChoose, onClose } = renderSheet();
    pressBuildDetails(root, OTHER_ENVIRONMENT.id);

    const detail = buildDetail(root);
    if (detail === null) {
      throw new Error('The build view did not open');
    }

    TestRenderer.act(() => {
      (detail.props.onClose as () => void)();
    });

    expect(onClose).toHaveBeenCalledTimes(1);
    // Reading a build's log is not choosing it: the session keeps the
    // environment it already had.
    expect(onChoose).not.toHaveBeenCalled();
  });

  it('returns to the list on Back without changing the pick', () => {
    const { root, onChoose, onClose } = renderSheet();
    pressBuildDetails(root, OTHER_ENVIRONMENT.id);

    const detail = buildDetail(root);
    if (detail === null) {
      throw new Error('The build view did not open');
    }

    TestRenderer.act(() => {
      (detail.props.onBack as () => void)();
    });

    expect(buildDetail(root)).toBeNull();
    expect(onChoose).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(rowPressable(root, ENVIRONMENT.name)).toBeDefined();
  });

  it('closes on Done in the list without changing the pick', () => {
    const { root, onChoose, onClose } = renderSheet();

    const [listHeader] = headers(root);
    if (!listHeader) {
      throw new Error('The list header did not render');
    }
    TestRenderer.act(() => {
      (listHeader.props.onDone as () => void)();
    });

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onChoose).not.toHaveBeenCalled();
  });

  it('paints the sheet surface behind its header instead of a tinted band', () => {
    const { root } = renderSheet();

    const [listHeader] = headers(root);
    // The sheet sizes to its content and never reaches the window top, so the
    // header reserves no status-bar clearance. It also paints the card surface
    // the sheet itself paints, so the header and the list read as one surface.
    // It sits under the sheet's own drag handle, so it leaves the handle's gap
    // to supply the space above the title.
    expect(listHeader?.props).toMatchObject({
      topInset: 'never',
      underHandle: true,
      surfaceClassName: 'bg-card',
    });
  });
});
