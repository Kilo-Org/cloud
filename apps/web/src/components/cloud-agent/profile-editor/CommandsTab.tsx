'use client';

import { useState } from 'react';
import { toast } from 'sonner';
import { Plus, Loader2, Trash2, Terminal } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import type {
  useProfileMutations,
  useCombinedProfileMutations,
} from '@/hooks/useCloudAgentProfiles';

type CommandsTabProps = {
  profileId: string;
  organizationId?: string;
  commands: { sequence: number; command: string }[];
  mutations:
    | ReturnType<typeof useProfileMutations>
    | ReturnType<typeof useCombinedProfileMutations>;
  readOnly?: boolean;
};

export function CommandsTab({
  profileId,
  organizationId,
  commands,
  mutations,
  readOnly = false,
}: CommandsTabProps) {
  const [isAdding, setIsAdding] = useState(false);
  const [newCommand, setNewCommand] = useState('');
  const [saving, setSaving] = useState(false);

  const handleAdd = async () => {
    // Only whitespace separates a blank draft from a command. A script keeps
    // its own text, including a leading or trailing newline.
    if (!newCommand.trim()) {
      toast.error('Command is required');
      return;
    }
    const current = commands.map(c => c.command);
    setSaving(true);
    try {
      await mutations.setCommands.mutateAsync({
        profileId,
        commands: [...current, newCommand],
        organizationId,
      });
      toast.success('Command added');
      setIsAdding(false);
      setNewCommand('');
    } catch {
      toast.error('Failed to add command');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (index: number) => {
    const updated = commands.filter((_, i) => i !== index).map(c => c.command);
    setSaving(true);
    try {
      await mutations.setCommands.mutateAsync({ profileId, commands: updated, organizationId });
      toast.success('Command deleted');
    } catch {
      toast.error('Failed to delete command');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-2 p-4">
      <div className="flex items-center gap-1.5">
        <Terminal className="text-muted-foreground h-3.5 w-3.5" />
        <span className="text-xs font-medium">Setup Commands</span>
      </div>

      {commands.map((cmd, i) => (
        <div
          key={`${cmd.sequence}-${i}`}
          className="hover:bg-accent/50 flex items-center gap-2 rounded-lg border p-2 transition-colors"
        >
          <span className="text-muted-foreground w-5 shrink-0 text-xs">{i + 1}.</span>
          <code className="bg-muted flex-1 truncate rounded px-2 py-0.5 font-mono text-xs">
            {cmd.command}
          </code>
          {!readOnly && (
            <Button
              variant="ghost"
              size="icon"
              className="text-destructive hover:text-destructive h-7 w-7 shrink-0"
              onClick={() => handleDelete(i)}
              disabled={saving}
              aria-label={`Delete command ${i + 1}`}
            >
              <Trash2 className="h-4 w-4" />
            </Button>
          )}
        </div>
      ))}

      {isAdding ? (
        <div className="space-y-3 rounded-lg border border-dashed p-3">
          <div className="grid gap-1.5">
            <Label className="text-xs">Command</Label>
            <Textarea
              value={newCommand}
              onChange={e => setNewCommand(e.target.value)}
              placeholder="npm install"
              className="min-h-20 resize-y font-mono text-sm leading-6"
              rows={3}
              spellCheck={false}
              autoCapitalize="none"
              autoCorrect="off"
              autoFocus
            />
          </div>
          <div className="flex justify-end gap-2">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setIsAdding(false);
                setNewCommand('');
              }}
              disabled={saving}
            >
              Cancel
            </Button>
            <Button size="sm" onClick={handleAdd} disabled={saving}>
              {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : 'Add'}
            </Button>
          </div>
        </div>
      ) : (
        !readOnly && (
          <Button
            variant="outline"
            className="h-11 w-full border-dashed"
            onClick={() => setIsAdding(true)}
          >
            <Plus className="mr-2 h-4 w-4" />
            Add Command
          </Button>
        )
      )}

      {commands.length === 0 && !isAdding && (
        <p className="text-muted-foreground py-2 text-center text-sm">
          No startup commands. Commands run in order when the session starts.
        </p>
      )}
    </div>
  );
}
