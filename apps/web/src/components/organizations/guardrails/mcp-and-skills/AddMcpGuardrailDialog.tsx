'use client';

import { useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useTRPC } from '@/lib/trpc/utils';
import { CustomMcpForm } from './CustomMcpForm';
import { invalidateMcpAllowListQueries } from './invalidate-mcp-guardrails';
import {
  McpRegistryPicker,
  selectionKey,
  type McpRegistrySource,
  type McpSelectionState,
} from './McpRegistryPicker';

type AddTab = McpRegistrySource | 'custom';

export function AddMcpGuardrailDialog({
  organizationId,
  onClose,
}: {
  organizationId: string;
  onClose: () => void;
}) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<AddTab>('kilo_marketplace');
  const [selection, setSelection] = useState<McpSelectionState>({});
  const [isAdding, setIsAdding] = useState(false);
  const openerRef = useRef<HTMLElement | null>(null);
  const selectedEntries = Object.values(selection);

  const addManyMutation = useMutation(trpc.organizations.mcpGuardrails.addMany.mutationOptions());

  const refresh = () => invalidateMcpAllowListQueries(queryClient, trpc, organizationId);

  const addSelected = async () => {
    setIsAdding(true);
    try {
      let results: Awaited<ReturnType<typeof addManyMutation.mutateAsync>>;
      try {
        results = await addManyMutation.mutateAsync({
          organizationId,
          items: selectedEntries.map(entry => ({
            type: 'mcp' as const,
            source: entry.source,
            sourceId: entry.sourceId,
            identityKey: entry.identityKey,
            ...(entry.isPackage ? { versionSpec: entry.versionSpec } : {}),
          })),
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : 'It couldn’t be added.';
        await refresh();
        toast.error(selectedEntries.map(entry => `${entry.name}: ${message}`).join('\n'));
        return;
      }

      const failures: string[] = [];
      const remaining: McpSelectionState = {};
      let added = 0;
      selectedEntries.forEach((entry, index) => {
        const result = results[index];
        if (result?.ok) {
          added += 1;
          return;
        }
        const message = result?.message ?? 'It couldn’t be added.';
        remaining[entry.key] = entry;
        failures.push(`${entry.name}: ${message}`);
      });

      await refresh();
      setSelection(remaining);
      if (added > 0) {
        toast.success(
          added === 1 ? 'Added 1 allowed MCP server.' : `Added ${added} allowed MCP servers.`
        );
      }
      if (failures.length > 0) {
        toast.error(failures.join('\n'));
      } else {
        onClose();
      }
    } finally {
      setIsAdding(false);
    }
  };

  const isRegistryTab = tab !== 'custom';

  return (
    <Dialog open onOpenChange={open => !open && !isAdding && onClose()}>
      <DialogContent
        onOpenAutoFocus={() => {
          if (document.activeElement instanceof HTMLElement) {
            openerRef.current = document.activeElement;
          }
        }}
        onCloseAutoFocus={event => {
          const opener = openerRef.current;
          openerRef.current = null;
          if (!opener?.isConnected || opener === document.body) return;
          event.preventDefault();
          opener.focus();
        }}
        className="sm:max-w-2xl"
      >
        <DialogHeader>
          <DialogTitle>Add server</DialogTitle>
          <DialogDescription>
            Allow users to access a known MCP server, or define a custom MCP server
          </DialogDescription>
        </DialogHeader>

        <Tabs value={tab} onValueChange={value => setTab(value as AddTab)}>
          <TabsList>
            <TabsTrigger value="kilo_marketplace">Kilo registry</TabsTrigger>
            <TabsTrigger value="mcp_registry">MCP registry</TabsTrigger>
            <TabsTrigger value="custom">Custom</TabsTrigger>
          </TabsList>

          {(['kilo_marketplace', 'mcp_registry'] as const).map(source => (
            <TabsContent key={source} value={source} className="mt-4">
              <McpRegistryPicker
                organizationId={organizationId}
                source={source}
                selection={selection}
                onToggle={(item, variant, checked) => {
                  const key = selectionKey(item.source, item.sourceId, variant.identityKey);
                  setSelection(current => {
                    if (!checked) {
                      const { [key]: _removed, ...rest } = current;
                      return rest;
                    }
                    return {
                      ...current,
                      [key]: {
                        key,
                        source: item.source,
                        sourceId: item.sourceId,
                        identityKey: variant.identityKey,
                        name: item.name,
                        isPackage: variant.target.kind === 'package',
                        versionSpec: variant.versionSpecHint ?? '',
                      },
                    };
                  });
                }}
                onVersionSpecChange={(key, versionSpec) =>
                  setSelection(current =>
                    current[key] ? { ...current, [key]: { ...current[key], versionSpec } } : current
                  )
                }
              />
            </TabsContent>
          ))}

          <TabsContent value="custom" className="mt-4">
            <CustomMcpForm
              organizationId={organizationId}
              onCancel={onClose}
              onSaved={async () => {
                await refresh();
                toast.success('Added 1 allowed MCP server.');
                onClose();
              }}
            />
          </TabsContent>
        </Tabs>

        {isRegistryTab && (
          <DialogFooter>
            <Button type="button" variant="outline" disabled={isAdding} onClick={onClose}>
              Cancel
            </Button>
            <Button
              type="button"
              disabled={selectedEntries.length === 0 || isAdding}
              onClick={() => void addSelected()}
            >
              {isAdding
                ? 'Adding…'
                : selectedEntries.length > 1
                  ? `Add ${selectedEntries.length} MCP servers`
                  : 'Add MCP server'}
            </Button>
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  );
}
