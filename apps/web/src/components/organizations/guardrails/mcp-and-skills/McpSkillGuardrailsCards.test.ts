import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { toast } from 'sonner';
import { McpGuardrailsCard, SkillGuardrailsCard } from './McpSkillGuardrailsCards';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

type MutationOptions = {
  onSuccess?: (data: unknown, variables: unknown, context: unknown) => unknown;
  onError?: (error: Error) => void;
};

type SwitchProps = {
  checked?: boolean;
  onCheckedChange?: (checked: boolean) => void;
  'aria-describedby'?: string;
};

const mockSetQueryData = jest.fn();
const mockInvalidateQueries = jest.fn();
const mockMutate = jest.fn();
const mockConfirm = jest.fn(async () => true);
const mockToastSuccess = toast.success as jest.Mock;
const mockToastError = toast.error as jest.Mock;
let mockCapturedMutationOptions: MutationOptions | undefined;
let mockCapturedSwitchProps: SwitchProps[] = [];
let mockMutationState: {
  isPending: boolean;
  variables: { type: 'mcp'; enforcement: 'off' | 'shadow' | 'enforce' } | undefined;
} = { isPending: false, variables: undefined };

jest.mock('@tanstack/react-query', () => ({
  useMutation: (options: MutationOptions) => {
    mockCapturedMutationOptions = options;
    return { mutate: mockMutate, ...mockMutationState };
  },
  useQueryClient: () => ({
    setQueryData: mockSetQueryData,
    invalidateQueries: mockInvalidateQueries,
  }),
}));

jest.mock('sonner', () => ({
  toast: { success: jest.fn(), error: jest.fn() },
}));

jest.mock('@/components/ui/confirm', () => ({
  useConfirm: () => mockConfirm,
}));

jest.mock('@/components/ui/switch', () => ({
  Switch: (props: SwitchProps) => {
    mockCapturedSwitchProps.push(props);
    return null;
  },
}));

jest.mock('@/lib/trpc/utils', () => {
  const trpc = {
    organizations: {
      mcpGuardrails: {
        setEnforcement: {
          mutationOptions: (options: MutationOptions) => options,
        },
        list: {
          queryKey: ({ organizationId }: { organizationId: string }) => [
            'organizations',
            'mcpGuardrails',
            'list',
            { organizationId },
          ],
        },
      },
    },
  };
  return { useTRPC: () => trpc };
});

const organizationId = 'org-1';
const queryKey = ['organizations', 'mcpGuardrails', 'list', { organizationId }];

const cachedList = {
  enforcement: {
    mcp: 'enforce' as const,
    skill: { enabled: true, scanBeforeUse: true },
  },
  guardrails: [
    {
      id: 'guardrail-1',
      type: 'mcp',
      name: 'Allowed server',
      description: null,
      source: 'custom',
      target: { kind: 'server', url: 'https://example.com' },
    },
  ],
};

function renderMcpCard({
  enforcement = 'enforce',
  allowedCount = 1,
  renderedAuditModes,
}: {
  enforcement?: 'off' | 'shadow' | 'enforce';
  allowedCount?: number;
  renderedAuditModes?: boolean[];
} = {}): { options?: MutationOptions; markup: string } {
  mockCapturedMutationOptions = undefined;
  mockCapturedSwitchProps = [];
  const markup = renderToStaticMarkup(
    React.createElement(McpGuardrailsCard, {
      organizationId,
      enforcement,
      allowedCount,
      children: (auditMode: boolean) => {
        renderedAuditModes?.push(auditMode);
        return React.createElement('div');
      },
    })
  );
  return { options: mockCapturedMutationOptions, markup };
}

function getElementTextById(markup: string, id: string): string {
  const escapedId = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = markup.match(new RegExp(`<[^>]*\\bid="${escapedId}"[^>]*>([\\s\\S]*?)<\\/`));
  return (match?.[1] ?? '')
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function renderSkillCard(): MutationOptions | undefined {
  mockCapturedMutationOptions = undefined;
  renderToStaticMarkup(
    React.createElement(SkillGuardrailsCard, {
      organizationId,
      guardrails: { enabled: true, scanBeforeUse: true },
    })
  );
  return mockCapturedMutationOptions;
}

beforeEach(() => {
  jest.clearAllMocks();
  mockSetQueryData.mockReset();
  mockInvalidateQueries.mockReset();
  mockMutate.mockReset();
  mockConfirm.mockReset();
  mockConfirm.mockResolvedValue(true);
  mockCapturedSwitchProps = [];
  mockMutationState = { isPending: false, variables: undefined };
});

describe('guardrails enforcement cache patching', () => {
  it('patches MCP enforcement from the mutation response without invalidating the list', () => {
    const { options } = renderMcpCard();
    mockSetQueryData.mockImplementation((_key, update) => update(cachedList));

    options?.onSuccess?.({ type: 'mcp', enforcement: 'shadow' }, {}, undefined);

    expect(mockSetQueryData).toHaveBeenCalledTimes(1);
    expect(mockSetQueryData.mock.calls[0]?.[0]).toEqual(queryKey);
    expect(mockSetQueryData.mock.results[0]?.value).toEqual({
      ...cachedList,
      enforcement: {
        mcp: 'shadow',
        skill: cachedList.enforcement.skill,
      },
    });
    expect(mockInvalidateQueries).not.toHaveBeenCalled();
    expect(mockToastSuccess).toHaveBeenCalledWith('Access saved.');
  });

  it('patches skill enforcement from the mutation response without invalidating the list', () => {
    const options = renderSkillCard();
    mockSetQueryData.mockImplementation((_key, update) => update(cachedList));

    options?.onSuccess?.({ type: 'skill', enabled: false, scanBeforeUse: false }, {}, undefined);

    expect(mockSetQueryData).toHaveBeenCalledTimes(1);
    expect(mockSetQueryData.mock.calls[0]?.[0]).toEqual(queryKey);
    expect(mockSetQueryData.mock.results[0]?.value).toEqual({
      ...cachedList,
      enforcement: {
        mcp: cachedList.enforcement.mcp,
        skill: { enabled: false, scanBeforeUse: false },
      },
    });
    expect(mockInvalidateQueries).not.toHaveBeenCalled();
    expect(mockToastSuccess).toHaveBeenCalledWith('Access saved.');
  });

  it('returns undefined for a missing cache entry instead of writing a partial object', () => {
    const { options } = renderMcpCard();
    mockSetQueryData.mockImplementation((_key, update) => update(undefined));

    options?.onSuccess?.({ type: 'mcp', enforcement: 'off' }, {}, undefined);

    expect(mockSetQueryData).toHaveBeenCalledTimes(1);
    expect(mockSetQueryData.mock.results[0]?.value).toBeUndefined();
    expect(mockInvalidateQueries).not.toHaveBeenCalled();
  });

  it('passes the pending MCP enforcement auditMode optimistically to children', () => {
    mockMutationState = { isPending: true, variables: { type: 'mcp', enforcement: 'enforce' } };
    const shadowEnforceModes: boolean[] = [];
    renderMcpCard({ enforcement: 'shadow', renderedAuditModes: shadowEnforceModes });
    expect(shadowEnforceModes).toEqual([false]);

    mockMutationState = { isPending: true, variables: { type: 'mcp', enforcement: 'shadow' } };
    const enforceShadowModes: boolean[] = [];
    renderMcpCard({ enforcement: 'enforce', renderedAuditModes: enforceShadowModes });
    expect(enforceShadowModes).toEqual([true]);

    mockMutationState = { isPending: true, variables: { type: 'mcp', enforcement: 'shadow' } };
    const offShadowModes: boolean[] = [];
    renderMcpCard({ enforcement: 'off', renderedAuditModes: offShadowModes });
    expect(offShadowModes).toEqual([true]);
  });

  it('does not render children when a pending MCP mutation disables guardrails', () => {
    mockMutationState = { isPending: true, variables: { type: 'mcp', enforcement: 'off' } };
    const renderedAuditModes: boolean[] = [];
    renderMcpCard({ enforcement: 'shadow', renderedAuditModes });
    expect(renderedAuditModes).toEqual([]);
  });

  it('derives children auditMode from server enforcement when idle', () => {
    const shadowModes: boolean[] = [];
    renderMcpCard({ enforcement: 'shadow', renderedAuditModes: shadowModes });
    expect(shadowModes).toEqual([true]);

    const enforceModes: boolean[] = [];
    renderMcpCard({ enforcement: 'enforce', renderedAuditModes: enforceModes });
    expect(enforceModes).toEqual([false]);
  });

  it('leaves cached enforcement unchanged when the mutation fails', () => {
    const { options } = renderMcpCard();

    options?.onError?.(new Error('nope'));

    expect(mockSetQueryData).not.toHaveBeenCalled();
    expect(mockInvalidateQueries).not.toHaveBeenCalled();
    expect(mockToastError).toHaveBeenCalledWith('nope');
  });
});

describe('MCP guardrails audit mode UX', () => {
  it('describes that enabling guardrails starts in audit mode and requires disabling it to block unapproved servers', () => {
    const { markup } = renderMcpCard({ enforcement: 'off' });
    const primarySwitch = mockCapturedSwitchProps[0];
    const descriptionId = primarySwitch?.['aria-describedby'];

    expect(descriptionId).toBeTruthy();
    const description = getElementTextById(markup, descriptionId!);
    expect(description).toMatch(/starts in audit mode/i);
    expect(description).toMatch(/recording connections/i);
    expect(description).toMatch(/turn audit mode off/i);
    expect(description).toMatch(/block servers you have not approved/i);
    expect(description).not.toMatch(/can only use the MCP servers you allow/i);
  });

  it('enables audit mode when the primary switch is turned on', () => {
    renderMcpCard({ enforcement: 'off' });
    const primarySwitch = mockCapturedSwitchProps[0];

    expect(primarySwitch?.checked).toBe(false);
    primarySwitch?.onCheckedChange?.(true);

    expect(mockMutate).toHaveBeenCalledWith({
      organizationId,
      type: 'mcp',
      enforcement: 'shadow',
    });
  });

  it('requires confirmation before disabling audit mode when no MCP servers are allowed', async () => {
    mockConfirm.mockResolvedValueOnce(false);
    renderMcpCard({ enforcement: 'shadow', allowedCount: 0 });
    const auditSwitch = mockCapturedSwitchProps[1];

    auditSwitch?.onCheckedChange?.(false);
    await Promise.resolve();
    expect(mockConfirm).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Block all MCP servers?', destructive: true })
    );
    expect(mockMutate).not.toHaveBeenCalled();

    mockConfirm.mockResolvedValueOnce(true);
    auditSwitch?.onCheckedChange?.(false);
    await Promise.resolve();
    expect(mockMutate).toHaveBeenCalledWith({
      organizationId,
      type: 'mcp',
      enforcement: 'enforce',
    });
  });
});
