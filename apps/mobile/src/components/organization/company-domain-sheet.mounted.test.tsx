import { createElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { act, type TestRenderer } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';
import { CompanyDomainSheet } from './company-domain-sheet';

const confirm = vi.hoisted(() => vi.fn());

vi.mock('react-native', () => ({ View: 'View', Pressable: 'Pressable' }));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/tab-screen', () => ({ SheetScrollView: 'SheetScrollView' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/form-field', () => ({ FormField: 'FormField' }));
vi.mock('@/components/ui/sheet', () => ({ Sheet: 'Sheet' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/dialog', () => ({
  useConfirmDialog: () => ({ confirm, dialog: null }),
}));

type SheetProps = Parameters<typeof CompanyDomainSheet>[0];

function propsOf(instance: TestRenderer.ReactTestInstance): Record<string, unknown> {
  return instance.props as Record<string, unknown>;
}

function hostProps(
  renderer: TestRenderer.ReactTestRenderer,
  type: string
): Record<string, unknown> {
  return propsOf(renderer.root.find(node => String(node.type) === type));
}

function fieldProps(renderer: TestRenderer.ReactTestRenderer): Record<string, unknown> {
  return hostProps(renderer, 'FormField');
}

function headerProps(renderer: TestRenderer.ReactTestRenderer): Record<string, unknown> {
  return hostProps(renderer, 'SheetHeader');
}

function clearButtonProps(renderer: TestRenderer.ReactTestRenderer): Record<string, unknown> {
  return hostProps(renderer, 'Button');
}

async function mountSheet(overrides: Partial<SheetProps> = {}) {
  const onSubmit = vi.fn<(companyDomain: string | null) => void>();
  const onClose = vi.fn<() => void>();
  const onDraftChange = vi.fn<() => void>();
  const rendered = await renderWithProviders(
    createElement(CompanyDomainSheet, {
      visible: true,
      storedDomain: 'acme.com',
      planEnded: false,
      pending: false,
      errorMessage: null,
      onSubmit,
      onClose,
      onDraftChange,
      ...overrides,
    })
  );
  return { ...rendered, onSubmit, onClose, onDraftChange };
}

beforeEach(() => {
  confirm.mockReset();
});

describe('CompanyDomainSheet', () => {
  it('opens an uncontrolled field with Save disabled until the draft changes', async () => {
    const { renderer, unmount } = await mountSheet();

    expect(hostProps(renderer, 'Sheet').visible).toBe(true);
    const field = fieldProps(renderer);
    expect(field.defaultValue).toBe('acme.com');
    expect(field.value).toBeUndefined();
    expect(field.disabled).toBe(false);
    expect(field.alwaysReserve).toBe(true);
    expect(field.error).toBeUndefined();
    expect(headerProps(renderer).title).toBe(i18n.t('organization.companyDomain.label'));
    expect(headerProps(renderer).doneDisabled).toBe(true);
    expect(clearButtonProps(renderer).disabled).toBe(false);
    unmount();
  });

  it('shows an inline validation error for an invalid domain and keeps Save disabled', async () => {
    const { renderer, unmount, onSubmit } = await mountSheet();

    act(() => {
      (fieldProps(renderer).onChangeText as (value: string) => void)('not a domain');
    });

    expect(fieldProps(renderer).error).toBe(i18n.t('organization.companyDomain.invalidDomain'));
    expect(headerProps(renderer).doneDisabled).toBe(true);
    act(() => {
      (headerProps(renderer).onDone as () => void)();
    });
    expect(onSubmit).not.toHaveBeenCalled();
    unmount();
  });

  it('saves the normalized hostname when the draft changes', async () => {
    const { renderer, unmount, onSubmit, onDraftChange } = await mountSheet();

    act(() => {
      (fieldProps(renderer).onChangeText as (value: string) => void)(
        '  https://münchen.de:8080/about?next=1#contact  '
      );
    });

    expect(fieldProps(renderer).error).toBeUndefined();
    expect(headerProps(renderer).doneDisabled).toBe(false);
    expect(onDraftChange).toHaveBeenCalled();
    act(() => {
      (headerProps(renderer).onDone as () => void)();
    });
    expect(onSubmit).toHaveBeenCalledWith('münchen.de');
    unmount();
  });

  it('keeps Save disabled for a URL that normalizes to the stored domain', async () => {
    const { renderer, unmount, onSubmit } = await mountSheet();

    act(() => {
      (fieldProps(renderer).onChangeText as (value: string) => void)('https://acme.com/about');
    });

    expect(headerProps(renderer).doneDisabled).toBe(true);
    act(() => {
      (headerProps(renderer).onDone as () => void)();
    });
    expect(onSubmit).not.toHaveBeenCalled();
    unmount();
  });

  it('sends null when the field is cleared or the Clear action is pressed', async () => {
    const { renderer, unmount, onSubmit } = await mountSheet();

    act(() => {
      (fieldProps(renderer).onChangeText as (value: string) => void)('   ');
    });
    expect(headerProps(renderer).doneDisabled).toBe(false);
    act(() => {
      (headerProps(renderer).onDone as () => void)();
    });
    expect(onSubmit).toHaveBeenLastCalledWith(null);

    onSubmit.mockClear();
    act(() => {
      (clearButtonProps(renderer).onPress as () => void)();
    });
    expect(onSubmit).toHaveBeenCalledWith(null);
    unmount();
  });

  it('disables Save, the field and Clear for a lapsed plan or a pending write', async () => {
    const lapsed = await mountSheet({ planEnded: true });
    expect(fieldProps(lapsed.renderer).disabled).toBe(true);
    expect(headerProps(lapsed.renderer).doneDisabled).toBe(true);
    expect(clearButtonProps(lapsed.renderer).disabled).toBe(true);
    act(() => {
      (headerProps(lapsed.renderer).onDone as () => void)();
      (clearButtonProps(lapsed.renderer).onPress as () => void)();
    });
    expect(lapsed.onSubmit).not.toHaveBeenCalled();
    lapsed.unmount();

    const pending = await mountSheet({ pending: true });
    expect(fieldProps(pending.renderer).disabled).toBe(true);
    expect(headerProps(pending.renderer).doneDisabled).toBe(true);
    expect(headerProps(pending.renderer).doneBusy).toBe(true);
    expect(clearButtonProps(pending.renderer).disabled).toBe(true);
    pending.unmount();
  });

  it('disables Clear when no domain is stored', async () => {
    const { renderer, unmount, onSubmit } = await mountSheet({ storedDomain: null });

    expect(fieldProps(renderer).defaultValue).toBe('');
    expect(clearButtonProps(renderer).disabled).toBe(true);
    expect(headerProps(renderer).doneDisabled).toBe(true);
    act(() => {
      (clearButtonProps(renderer).onPress as () => void)();
    });
    expect(onSubmit).not.toHaveBeenCalled();
    unmount();
  });

  it('renders a mutation error inline with reserved space and keeps the sheet open', async () => {
    const { renderer, unmount } = await mountSheet({ errorMessage: 'Could not save the domain' });

    expect(hostProps(renderer, 'Sheet').visible).toBe(true);
    expect(fieldProps(renderer).error).toBe('Could not save the domain');
    expect(fieldProps(renderer).alwaysReserve).toBe(true);
    expect(fieldProps(renderer).reserveErrorMessages).toEqual(
      expect.arrayContaining([
        i18n.t('organization.companyDomain.invalidDomain'),
        'Could not save the domain',
      ])
    );
    unmount();
  });

  it('shows a validation error for a fixture draft that opens invalid', async () => {
    const { renderer, unmount } = await mountSheet({ initialDraft: 'not a domain' });

    expect(fieldProps(renderer).defaultValue).toBe('not a domain');
    expect(fieldProps(renderer).error).toBe(i18n.t('organization.companyDomain.invalidDomain'));
    expect(headerProps(renderer).doneDisabled).toBe(true);
    unmount();
  });

  it('asks before discarding a dirty draft and closes a clean sheet directly', async () => {
    const { renderer, unmount, onClose } = await mountSheet();

    act(() => {
      (headerProps(renderer).onCancel as () => void)();
    });
    expect(onClose).toHaveBeenCalledOnce();

    act(() => {
      (fieldProps(renderer).onChangeText as (value: string) => void)('new.example');
    });
    confirm.mockClear();
    act(() => {
      (headerProps(renderer).onCancel as () => void)();
    });
    expect(onClose).toHaveBeenCalledOnce();
    expect(confirm).toHaveBeenCalledOnce();
    const options = confirm.mock.calls[0]?.[0] as { onConfirm?: () => void } | undefined;
    options?.onConfirm?.();
    expect(onClose).toHaveBeenCalledTimes(2);
    unmount();
  });
});
