'use client';

import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { useTRPC } from '@/lib/trpc/utils';
import type { OrganizationGuardrailRow } from './guardrail-types';
import { CustomMcpForm } from './CustomMcpForm';
import { invalidateMcpAllowListQueries } from './invalidate-mcp-guardrails';

export function EditMcpGuardrailDialog({
  organizationId,
  guardrail,
  onClose,
}: {
  organizationId: string;
  guardrail: OrganizationGuardrailRow;
  onClose: () => void;
}) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();

  return (
    <Dialog open onOpenChange={open => !open && onClose()}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Edit server</DialogTitle>
          <DialogDescription>
            Packages are matched by name, so members can’t run a different program through an
            allowed launcher.
          </DialogDescription>
        </DialogHeader>
        <CustomMcpForm
          organizationId={organizationId}
          guardrail={guardrail}
          onCancel={onClose}
          onSaved={async () => {
            await invalidateMcpAllowListQueries(queryClient, trpc, organizationId);
            toast.success('MCP server saved.');
            onClose();
          }}
        />
      </DialogContent>
    </Dialog>
  );
}
