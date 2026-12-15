'use client';

import { useId, useState } from 'react';
import { skipToken, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  sessionShareDurationSchema,
  type SessionShareDuration,
  type SessionShareOptions,
} from '@kilocode/session-ingest-contracts';
import { Check, Copy, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { useRawTRPCClient, useTRPC } from '@/lib/trpc/utils';
import { useSessionSharing } from './hooks/useSessionSharing';
import { getSessionSharePanelControls } from './session-sharing';

const durations = [
  { value: '1h', label: '1 hour' },
  { value: '1d', label: '1 day' },
  { value: '7d', label: '7 days' },
  { value: '30d', label: '30 days' },
  { value: 'forever', label: 'Never expires' },
] satisfies { value: SessionShareDuration; label: string }[];

export function SessionSharePanel({
  kiloSessionId,
  cloudAgentSessionId,
  organizationId,
  open,
  isSharing,
  onSharingChange,
}: {
  kiloSessionId?: string;
  cloudAgentSessionId?: string | null;
  organizationId?: string;
  open: boolean;
  isSharing: boolean;
  onSharingChange: (isSharing: boolean) => void;
}) {
  const id = useId();
  const [duration, setDuration] = useState<SessionShareDuration>('7d');
  const [includeNewMessages, setIncludeNewMessages] = useState(false);
  const [share, setShare] = useState<({ url: string } & SessionShareOptions) | null>(null);
  const [isCreating, setIsCreating] = useState(false);
  const [isUnsharing, setIsUnsharing] = useState(false);
  const [isCopied, setIsCopied] = useState(false);
  const trpc = useRawTRPCClient();
  const trpcQuery = useTRPC();
  const queryClient = useQueryClient();
  const sessionDetail = useQuery(
    trpcQuery.cliSessionsV2.get.queryOptions(
      open && kiloSessionId ? { session_id: kiloSessionId } : skipToken,
      { staleTime: 0, retry: false }
    )
  );
  const shareKey = kiloSessionId
    ? trpcQuery.cliSessionsV2.get.queryKey({ session_id: kiloSessionId })
    : null;
  const sharingDisabledReason = useSessionSharing({
    kiloSessionId,
    cloudAgentSessionId,
    organizationId,
    enabled: open,
  });
  const controls = getSessionSharePanelControls({
    sessionDetail: sessionDetail.data,
    hasCreatedLink: share !== null,
    sharingDisabledReason,
  });
  const isBusy = isSharing || isUnsharing;

  const updateCachedShareStatus = (publicId: string | null) => {
    if (shareKey === null) return;
    const cached = queryClient.getQueryData(shareKey);
    if (cached !== undefined) {
      queryClient.setQueryData(shareKey, { ...cached, public_id: publicId });
    }
  };

  const refreshShareStatus = () => {
    if (shareKey !== null) {
      void queryClient.invalidateQueries({ queryKey: shareKey });
    }
    void queryClient.invalidateQueries({ queryKey: trpcQuery.cliSessionsV2.list.queryKey() });
    void queryClient.invalidateQueries({ queryKey: trpcQuery.cliSessionsV2.search.queryKey() });
  };

  const handleShare = async () => {
    if (!kiloSessionId || sharingDisabledReason) return;
    onSharingChange(true);
    setIsCreating(true);
    const options = { duration, include_new_messages: includeNewMessages };
    try {
      const result = await trpc.cliSessionsV2.share.mutate({
        session_id: kiloSessionId,
        ...options,
      });
      setShare({
        url: new URL(`/s/${result.share_token}`, window.location.origin).toString(),
        ...options,
      });
      if (result.public_id !== null) {
        updateCachedShareStatus(result.public_id);
      }
      refreshShareStatus();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Failed to share session');
    } finally {
      setIsCreating(false);
      onSharingChange(false);
    }
  };

  const handleUnshare = async () => {
    if (!kiloSessionId || isUnsharing) return;
    onSharingChange(true);
    setIsUnsharing(true);
    try {
      await trpc.cliSessionsV2.unshare.mutate({ session_id: kiloSessionId });
      setShare(null);
      updateCachedShareStatus(null);
      refreshShareStatus();
      toast.success('Link revoked');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Failed to unshare session');
    } finally {
      setIsUnsharing(false);
      onSharingChange(false);
    }
  };

  const handleCopy = async () => {
    if (!share) return;
    try {
      await navigator.clipboard.writeText(share.url);
      setIsCopied(true);
      toast.success('Link copied to clipboard');
      setTimeout(() => setIsCopied(false), 2000);
    } catch {
      toast.error('Failed to copy link');
    }
  };

  const unshareButton = (
    <Button
      type="button"
      variant="outline"
      onClick={() => void handleUnshare()}
      disabled={isBusy}
      className="w-full"
    >
      {isUnsharing && <Loader2 className="size-4 animate-spin" />}
      {isUnsharing ? 'Unsharing...' : 'Unshare'}
    </Button>
  );

  if (share) {
    const label = durations.find(option => option.value === share.duration)?.label;
    return (
      <div className="space-y-3">
        <p className="text-muted-foreground text-sm">
          {share.duration === 'forever'
            ? 'This link never expires.'
            : `This link expires in ${label}.`}{' '}
          {share.include_new_messages ? 'New messages are included.' : 'New messages are excluded.'}
        </p>
        <div className="ph-no-capture overflow-hidden rounded-md border bg-muted/50 p-3">
          <a
            href={share.url}
            target="_blank"
            rel="noopener noreferrer"
            className="block text-sm break-all underline underline-offset-4"
          >
            {share.url}
          </a>
        </div>
        <Button type="button" variant="outline" onClick={handleCopy} className="w-full">
          {isCopied ? <Check className="size-4" /> : <Copy className="size-4" />}
          {isCopied ? 'Copied' : 'Copy link'}
        </Button>
        {unshareButton}
      </div>
    );
  }

  if (!controls.showUnshare && controls.disabledReason) {
    return (
      <p className="text-muted-foreground text-sm" role="status">
        {controls.disabledReason}
      </p>
    );
  }

  return (
    <div className="space-y-4">
      {controls.showUnshare && (
        <div className="space-y-3">
          <p className="text-muted-foreground text-sm">This session has an active public link.</p>
          {unshareButton}
        </div>
      )}
      {controls.showCreateLink ? (
        <>
          <div className="space-y-2">
            <Label htmlFor={`${id}-duration`}>Link duration</Label>
            <Select
              value={duration}
              onValueChange={value => setDuration(sessionShareDurationSchema.parse(value))}
              disabled={isBusy}
            >
              <SelectTrigger id={`${id}-duration`} className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {durations.map(option => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="flex items-start justify-between gap-4">
            <div className="space-y-2">
              <Label htmlFor={`${id}-messages`}>Include new messages</Label>
              <p id={`${id}-messages-help`} className="text-muted-foreground text-xs">
                {includeNewMessages
                  ? 'Anyone with this link can also read messages added later.'
                  : 'Only content received before you create the link is included.'}
              </p>
            </div>
            <Switch
              id={`${id}-messages`}
              checked={includeNewMessages}
              onCheckedChange={setIncludeNewMessages}
              disabled={isBusy}
              aria-describedby={`${id}-messages-help`}
            />
          </div>
          <p className="text-muted-foreground text-xs">
            Anyone with this link can view the shared content. Creating a new link replaces any
            previous link. You can unshare at any time.
          </p>
          <Button onClick={handleShare} disabled={isBusy || !kiloSessionId} className="w-full">
            {isCreating && <Loader2 className="size-4 animate-spin" />}
            {isCreating ? 'Creating link...' : 'Create new link'}
          </Button>
        </>
      ) : (
        <p className="text-muted-foreground text-sm" role="status">
          {controls.disabledReason}
        </p>
      )}
    </div>
  );
}
