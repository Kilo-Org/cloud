// RepoToggleRow regression coverage for the shared repository checkbox row:
// a long name truncates with a middle ellipsis inside its own box (so the
// distinguishing suffix shows and the label never reaches the trailing
// checkmark), a private repo renders the lock icon before the name, and the
// privacy of a private row reaches the accessible name instead of the glyph.
import { act, type ElementType, type ReactElement } from 'react';
import { TestRenderer } from '@/test/renderer';
import { describe, expect, it, vi } from 'vitest';

import { RepoToggleRow } from './repo-toggle-row';

vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/icons', () => ({ Lock: 'Lock' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ mutedForeground: '#777777' }),
}));
const choiceRowRenders = vi.hoisted(() => ({ count: 0 }));
vi.mock('@/components/ui/choice-row', async () => {
  const { createElement: create } = await import('react');
  return {
    ChoiceRow: (props: Record<string, unknown>) => {
      choiceRowRenders.count += 1;
      return create('ChoiceRow', props);
    },
  };
});
vi.mock('@/lib/utils', () => ({
  cn: (...parts: unknown[]) => parts.filter(Boolean).join(' '),
}));
// The catalog copy itself is checked by tools/i18n; here the mock only has to
// show which key the row names itself with and that it interpolates the name.
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: { name?: string }) =>
      values?.name === undefined ? key : `${values.name} | ${key}`,
  }),
}));

const LONG_NAME =
  'xmvd1ps9t28-aarav-consultant/xmvd1ps9t28-open-source-kubernetes-dashboard-engine-sandbox-003';

const TEXT = 'Text' as ElementType;
const LOCK = 'Lock' as ElementType;
const CHOICE_ROW = 'ChoiceRow' as ElementType;

const noop = (): void => undefined;

let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;

function renderRow(element: ReactElement) {
  act(() => {
    if (renderer) {
      renderer.update(element);
    } else {
      renderer = TestRenderer.create(element);
    }
  });
  if (!renderer) {
    throw new Error('Missing RepoToggleRow renderer');
  }
  return renderer.root;
}

describe('<RepoToggleRow>', () => {
  it('truncates a long name with a middle ellipsis inside its own box', () => {
    const root = renderRow(
      <RepoToggleRow repo={{ id: 1, fullName: LONG_NAME }} selected={false} onPress={noop} />
    );
    const label = root.findByType(TEXT);
    expect(label.props.numberOfLines).toBe(1);
    expect(label.props.ellipsizeMode).toBe('middle');
    expect(label.props.children).toBe(LONG_NAME);
    // The name sits in a min-w-0 flex-1 box, so it truncates within the space
    // left of the checkmark instead of overflowing into it.
    const box = root.findAll(node => Object.is(node.type, 'View'))[1];
    expect(box).toBeDefined();
    expect(String(box?.props.className)).toContain('min-w-0');
    expect(String(box?.props.className)).toContain('flex-1');
  });

  it('renders the lock icon for a private repo inside a decorative wrapper', () => {
    const root = renderRow(
      <RepoToggleRow repo={{ id: 1, fullName: LONG_NAME, private: true }} selected onPress={noop} />
    );
    expect(root.findAllByType(LOCK)).toHaveLength(1);
    // The glyph itself carries no text, so the row exposes it to no screen
    // reader: the privacy is in the name below, and nothing else.
    expect(root.findByType(LOCK).parent?.props).toMatchObject({
      accessibilityElementsHidden: true,
      importantForAccessibility: 'no-hide-descendants',
    });
  });

  it('names a private row with its privacy qualifier and keeps its selection state', () => {
    const root = renderRow(
      <RepoToggleRow
        repo={{ id: 1, fullName: 'acme/api', private: true }}
        selected
        onPress={noop}
      />
    );
    expect(root.findByType(CHOICE_ROW).props).toMatchObject({
      accessibleName: 'acme/api | common.privateRepositoryA11y',
      selected: true,
      multi: true,
    });
  });

  it('names a public row with its full name', () => {
    const root = renderRow(
      <RepoToggleRow repo={{ id: 1, fullName: 'owner/repo' }} selected onPress={noop} />
    );
    expect(root.findAllByType(LOCK)).toHaveLength(0);
    expect(root.findByType(CHOICE_ROW).props).toMatchObject({
      accessibleName: 'owner/repo',
      selected: true,
    });
  });

  it('names every row it renders, enabled or disabled', () => {
    const variants = [
      { repo: { id: 1, fullName: 'owner/repo' }, name: 'owner/repo' },
      {
        repo: { id: 2, fullName: 'acme/api', private: true },
        name: 'acme/api | common.privateRepositoryA11y',
      },
    ];
    for (const disabled of [false, true]) {
      for (const variant of variants) {
        const root = renderRow(
          <RepoToggleRow repo={variant.repo} selected={false} disabled={disabled} onPress={noop} />
        );
        expect(root.findByType(CHOICE_ROW).props.accessibleName).toBe(variant.name);
      }
    }
  });

  it('does not re-render its content when a parent re-renders with unchanged props', () => {
    choiceRowRenders.count = 0;
    const repo = { id: 1, fullName: 'owner/repo' };
    const element = () => <RepoToggleRow repo={repo} selected={false} onPress={noop} />;

    renderRow(element());
    expect(choiceRowRenders.count).toBe(1);
    renderRow(element());
    expect(choiceRowRenders.count).toBe(1);
  });

  it('dims the name itself when the row cannot be picked', () => {
    // This row supplies its own content, so ChoiceRow never touches its copy:
    // the label carries the unavailable cue with the muted token.
    const row = (disabled: boolean) =>
      renderRow(
        <RepoToggleRow
          repo={{ id: 1, fullName: 'owner/repo' }}
          selected={false}
          disabled={disabled}
          onPress={noop}
        />
      ).findByType(TEXT);

    expect(String(row(true).props.className)).toContain('text-muted-foreground');
    expect(String(row(false).props.className)).toBe('text-sm');
  });
});
