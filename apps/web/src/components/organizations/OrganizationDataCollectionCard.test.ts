import { afterAll, afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  DataCollection,
  DataCollectionSelect as DataCollectionSelectComponent,
} from './OrganizationDataCollectionCard';

type SelectProps = {
  value?: string;
  onValueChange?: (key: string) => void | Promise<void>;
  disabled?: boolean;
};

const mockMutateAsync = jest.fn<(input: unknown) => Promise<void>>();
let mockIsPending = false;
let mockSelectProps: SelectProps | undefined;
let mockSelectDisabled = false;

jest.mock('@/app/api/organizations/hooks', () => ({
  useOrganizationWithMembers: () => ({ data: undefined, isLoading: true }),
  useUpdateOrganizationDataCollection: () => ({
    isPending: mockIsPending,
    mutateAsync: mockMutateAsync,
  }),
}));
jest.mock('@/lib/organizations/use-organization-read-only', () => ({
  useOrganizationReadOnly: () => false,
}));
jest.mock('./OrganizationContext', () => ({ useUserOrganizationRole: () => 'owner' }));
jest.mock('@/components/ui/select', () => {
  const ReactActual = jest.requireActual<typeof React>('react');
  return {
    Select: (props: SelectProps & { children?: React.ReactNode }) => {
      mockSelectProps = props;
      mockSelectDisabled = Boolean(props.disabled);
      return ReactActual.createElement('div', null, props.children);
    },
    SelectTrigger: (props: { children?: React.ReactNode } & Record<string, unknown>) =>
      ReactActual.createElement(
        'button',
        { ...props, disabled: mockSelectDisabled },
        props.children
      ),
    SelectValue: (props: { children?: React.ReactNode }) =>
      ReactActual.createElement('span', null, props.children),
    // Radix Select does not render its closed popup content during SSR.
    SelectContent: () => null,
    SelectItem: (props: { children?: React.ReactNode }) =>
      ReactActual.createElement('div', null, props.children),
  };
});
jest.mock('sonner', () => ({ toast: { success: jest.fn(), error: jest.fn() } }));

const previousReact = Reflect.get(globalThis, 'React');
let DataCollectionSelect: typeof DataCollectionSelectComponent;
let toastSuccess: jest.Mock;
let toastError: jest.Mock;

beforeAll(async () => {
  Object.assign(globalThis, { React });
  ({ DataCollectionSelect } = await import('./OrganizationDataCollectionCard'));
  const { toast } = await import('sonner');
  toastSuccess = toast.success as unknown as jest.Mock;
  toastError = toast.error as unknown as jest.Mock;
});

afterEach(() => {
  mockMutateAsync.mockReset();
  mockMutateAsync.mockResolvedValue(undefined);
  mockIsPending = false;
  mockSelectProps = undefined;
  mockSelectDisabled = false;
  toastSuccess.mockReset();
  toastError.mockReset();
});

afterAll(() => {
  if (previousReact === undefined) Reflect.deleteProperty(globalThis, 'React');
  else Reflect.set(globalThis, 'React', previousReact);
});

function render(value: DataCollection, disabled = false) {
  mockSelectProps = undefined;
  return renderToStaticMarkup(
    createElement(DataCollectionSelect, { id: 'policy', organizationId: 'org', value, disabled })
  );
}

function getSelectProps(): SelectProps {
  if (!mockSelectProps) throw new Error('Select was not rendered');
  return mockSelectProps;
}

const STORED_OPTIONS = [
  [null, 'default', 'Kilo default', ['Allow data collection', 'Deny data collection']],
  ['allow', 'allow', 'Allow data collection', ['Kilo default', 'Deny data collection']],
  ['deny', 'deny', 'Deny data collection', ['Kilo default', 'Allow data collection']],
] as const;

describe('DataCollectionSelect', () => {
  it.each(STORED_OPTIONS)('shows a stored %s as "%s"', (value, key, label, hiddenLabels) => {
    const markup = render(value);
    expect(getSelectProps().value).toBe(key);
    expect(markup).toContain(label);
    for (const hidden of hiddenLabels) {
      expect(markup).not.toContain(hidden);
    }
  });

  it('disables the control for readers who cannot edit', () => {
    expect(render('deny', true)).toContain('disabled=""');
    expect(render('deny')).not.toContain('disabled=""');
  });

  it('disables the control while the update mutation is pending', () => {
    mockIsPending = true;
    const markup = render('allow', false);
    expect(getSelectProps().disabled).toBe(true);
    expect(markup).toContain('disabled=""');
  });

  it.each([
    ['default', null],
    ['allow', 'allow'],
    ['deny', 'deny'],
  ] as const)('maps selecting "%s" to %j and updates the organization', async (key, expected) => {
    render(key === 'default' ? 'allow' : null);
    await getSelectProps().onValueChange?.(key);
    expect(mockMutateAsync).toHaveBeenCalledTimes(1);
    expect(mockMutateAsync).toHaveBeenCalledWith({
      organizationId: 'org',
      dataCollection: expected,
    });
  });

  it.each([
    [null, 'default'],
    ['allow', 'allow'],
    ['deny', 'deny'],
  ] as const)('ignores selecting an unchanged option for value %j', async (value, key) => {
    render(value);
    await getSelectProps().onValueChange?.(key);
    expect(mockMutateAsync).not.toHaveBeenCalled();
    expect(toastSuccess).not.toHaveBeenCalled();
    expect(toastError).not.toHaveBeenCalled();
  });

  it('ignores unknown option keys', async () => {
    render('allow');
    await getSelectProps().onValueChange?.('unknown');
    expect(mockMutateAsync).not.toHaveBeenCalled();
    expect(toastSuccess).not.toHaveBeenCalled();
    expect(toastError).not.toHaveBeenCalled();
  });

  it('shows a success toast when the update resolves', async () => {
    render('allow');
    await getSelectProps().onValueChange?.('deny');
    expect(toastSuccess).toHaveBeenCalledWith('Data collection policy updated successfully');
    expect(toastError).not.toHaveBeenCalled();
  });

  it('shows the error message when the update rejects with an Error', async () => {
    mockMutateAsync.mockRejectedValue(new Error('Permission denied'));
    render('allow');
    await getSelectProps().onValueChange?.('deny');
    expect(toastError).toHaveBeenCalledWith('Permission denied');
    expect(toastSuccess).not.toHaveBeenCalled();
  });

  it('shows a fallback error toast when the update rejects with a non-Error value', async () => {
    mockMutateAsync.mockRejectedValue('unexpected');
    render('allow');
    await getSelectProps().onValueChange?.('deny');
    expect(toastError).toHaveBeenCalledWith('Failed to update data collection policy');
    expect(toastSuccess).not.toHaveBeenCalled();
  });
});
