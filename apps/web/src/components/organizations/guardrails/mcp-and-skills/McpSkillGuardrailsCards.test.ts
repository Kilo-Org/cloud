import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { toast } from 'sonner';
import { McpGuardrailsCard, SkillGuardrailsCard } from './McpSkillGuardrailsCards';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

type MutationOptions = {
  onSuccess?: (data: unknown, variables: unknown, context: unknown) => unknown;
  onError?: (error: Error) => void;
};

const mockSetQueryData = jest.fn();
const mockInvalidateQueries = jest.fn();
const mockConfirm = jest.fn(async () => true);
const mockToastSuccess = toast.success as jest.Mock;
const mockToastError = toast.error as jest.Mock;
let mockCapturedMutationOptions: MutationOptions | undefined;
let mockMutationState: {
  isPending: boolean;
  variables: { type: 'mcp'; enforcement: 'off' | 'shadow' | 'enforce' } | undefined;
} = { isPending: false, variables: undefined };

jest.mock('@tanstack/react-query', () => ({
  useMutation: (options: MutationOptions) => {
    mockCapturedMutationOptions = options;
    return { mutate: jest.fn(), ...mockMutationState };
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
  Switch: () => null,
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
  renderedAuditModes,
}: {
  enforcement?: 'off' | 'shadow' | 'enforce';
  renderedAuditModes?: boolean[];
} = {}): MutationOptions | undefined {
  mockCapturedMutationOptions = undefined;
  renderToStaticMarkup(
    React.createElement(McpGuardrailsCard, {
      organizationId,
      enforcement,
      allowedCount: 1,
      children: (auditMode: boolean) => {
        renderedAuditModes?.push(auditMode);
        return React.createElement('div');
      },
    })
  );
  return mockCapturedMutationOptions;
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
  mockMutationState = { isPending: false, variables: undefined };
});

describe('guardrails enforcement cache patching', () => {
  it('patches MCP enforcement from the mutation response without invalidating the list', () => {
    const options = renderMcpCard();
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
    const options = renderMcpCard();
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
    const options = renderMcpCard();

    options?.onError?.(new Error('nope'));

    expect(mockSetQueryData).not.toHaveBeenCalled();
    expect(mockInvalidateQueries).not.toHaveBeenCalled();
    expect(mockToastError).toHaveBeenCalledWith('nope');
  });
});
