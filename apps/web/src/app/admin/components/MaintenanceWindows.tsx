'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';

import { MaintenanceWindowAudience, type MaintenanceWindowStatus } from '@kilocode/db/schema-types';
import { useTRPC } from '@/lib/trpc/utils';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Textarea } from '@/components/ui/textarea';

function formatUtc(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return `${date.toISOString().replace('T', ' ').slice(0, 16)} UTC`;
}

export const statusBadge: Record<MaintenanceWindowStatus, React.ReactNode> = {
  scheduled: <Badge>scheduled</Badge>,
  cancelled: <Badge variant="secondary">cancelled</Badge>,
  completed: <Badge variant="outline">completed</Badge>,
};

export const audienceLabels: Record<MaintenanceWindowAudience, string> = {
  all: 'All organizations',
  enterprise: 'Enterprise organizations',
};

export function parseAudience(value: string): MaintenanceWindowAudience | undefined {
  const parsed = MaintenanceWindowAudience.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

export function MaintenanceWindows() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const confirm = useConfirm();
  const { data: windows, isLoading } = useQuery(trpc.admin.maintenance.list.queryOptions());

  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [affectedServices, setAffectedServices] = useState('');
  const [startsAt, setStartsAt] = useState(() =>
    new Date(Date.now() + 60 * 60 * 1000).toISOString().slice(0, 16)
  );
  const [endsAt, setEndsAt] = useState(() =>
    new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString().slice(0, 16)
  );
  const [noticeLeadHours, setNoticeLeadHours] = useState(72);
  const [audience, setAudience] = useState<MaintenanceWindowAudience>('all');

  const create = useMutation(
    trpc.admin.maintenance.create.mutationOptions({
      onSuccess: () => {
        toast.success('Maintenance window created');
        setTitle('');
        setBody('');
        setAffectedServices('');
        void queryClient.invalidateQueries({
          queryKey: trpc.admin.maintenance.list.queryKey(),
        });
      },
      onError: error => toast.error(error.message || 'Failed to create maintenance window'),
    })
  );

  const cancel = useMutation(
    trpc.admin.maintenance.cancel.mutationOptions({
      onSuccess: result => {
        toast.success(
          result.cancelled ? 'Maintenance window cancelled' : 'Window is no longer scheduled'
        );
        void queryClient.invalidateQueries({
          queryKey: trpc.admin.maintenance.list.queryKey(),
        });
      },
      onError: error => toast.error(error.message || 'Failed to cancel maintenance window'),
    })
  );

  function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const services = affectedServices
      .split(/[\n,]/)
      .map(service => service.trim())
      .filter(Boolean);

    create.mutate({
      title,
      body,
      affected_services: services,
      starts_at: new Date(`${startsAt}:00Z`).toISOString(),
      ends_at: new Date(`${endsAt}:00Z`).toISOString(),
      notice_lead_hours: noticeLeadHours,
      audience,
    });
  }

  return (
    <div className="flex w-full flex-col gap-6">
      <Card>
        <CardHeader>
          <CardTitle>Schedule maintenance</CardTitle>
        </CardHeader>
        <CardContent>
          <form className="grid gap-4 md:grid-cols-2" onSubmit={handleSubmit}>
            <div className="flex flex-col gap-2 md:col-span-2">
              <Label htmlFor="maintenance-title">Title</Label>
              <Input
                id="maintenance-title"
                required
                maxLength={200}
                value={title}
                onChange={event => setTitle(event.target.value)}
              />
            </div>

            <div className="flex flex-col gap-2 md:col-span-2">
              <Label htmlFor="maintenance-body">Message to customers (optional)</Label>
              <Textarea
                id="maintenance-body"
                rows={4}
                maxLength={5000}
                value={body}
                onChange={event => setBody(event.target.value)}
              />
            </div>

            <div className="flex flex-col gap-2">
              <Label htmlFor="maintenance-start">Starts (UTC)</Label>
              <Input
                id="maintenance-start"
                type="datetime-local"
                required
                value={startsAt}
                onChange={event => setStartsAt(event.target.value)}
              />
            </div>

            <div className="flex flex-col gap-2">
              <Label htmlFor="maintenance-end">Ends (UTC)</Label>
              <Input
                id="maintenance-end"
                type="datetime-local"
                required
                value={endsAt}
                onChange={event => setEndsAt(event.target.value)}
              />
            </div>

            <div className="flex flex-col gap-2 md:col-span-2">
              <Label htmlFor="maintenance-services">
                Affected services (comma or newline separated)
              </Label>
              <Input
                id="maintenance-services"
                required
                value={affectedServices}
                onChange={event => setAffectedServices(event.target.value)}
              />
            </div>

            <div className="flex flex-col gap-2">
              <Label htmlFor="maintenance-lead">Notice lead time (hours)</Label>
              <Input
                id="maintenance-lead"
                type="number"
                min={0}
                max={336}
                value={noticeLeadHours}
                onChange={event => setNoticeLeadHours(Number(event.target.value))}
              />
            </div>

            <div className="flex flex-col gap-2">
              <Label htmlFor="maintenance-audience">Audience</Label>
              <select
                id="maintenance-audience"
                className="border-input bg-background h-9 rounded-md border px-3 text-sm"
                value={audience}
                onChange={event => {
                  const nextAudience = parseAudience(event.target.value);
                  if (nextAudience) setAudience(nextAudience);
                }}
              >
                {MaintenanceWindowAudience.options.map(value => (
                  <option key={value} value={value}>
                    {audienceLabels[value]}
                  </option>
                ))}
              </select>
            </div>

            <div className="md:col-span-2">
              <Button type="submit" disabled={create.isPending}>
                {create.isPending ? 'Creating...' : 'Create maintenance window'}
              </Button>
            </div>
          </form>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Maintenance windows</CardTitle>
        </CardHeader>
        <CardContent>
          {isLoading ? (
            <p className="text-muted-foreground py-4 text-sm">Loading...</p>
          ) : !windows || windows.length === 0 ? (
            <p className="text-muted-foreground py-4 text-sm">No maintenance windows yet.</p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Title</TableHead>
                  <TableHead>Window</TableHead>
                  <TableHead>Audience</TableHead>
                  <TableHead>Lead</TableHead>
                  <TableHead>Services</TableHead>
                  <TableHead>Notified</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead />
                </TableRow>
              </TableHeader>
              <TableBody>
                {windows.map(window => (
                  <TableRow key={window.id}>
                    <TableCell className="font-medium">{window.title}</TableCell>
                    <TableCell className="whitespace-nowrap text-sm">
                      {formatUtc(window.starts_at)} – {formatUtc(window.ends_at)}
                    </TableCell>
                    <TableCell>{window.audience}</TableCell>
                    <TableCell>{window.notice_lead_hours}h</TableCell>
                    <TableCell className="text-sm">{window.affected_services.join(', ')}</TableCell>
                    <TableCell>{window.noticed_recipients}</TableCell>
                    <TableCell>{statusBadge[window.status]}</TableCell>
                    <TableCell>
                      {window.status === 'scheduled' ? (
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={cancel.isPending}
                          onClick={async () => {
                            const ok = await confirm({
                              title: 'Cancel this maintenance window?',
                              description:
                                'This cannot be undone. Recipients who already received a notice will get a cancellation email.',
                              confirmLabel: 'Cancel window',
                              cancelLabel: 'Keep window',
                              destructive: true,
                            });
                            if (ok) cancel.mutate({ id: window.id });
                          }}
                        >
                          Cancel
                        </Button>
                      ) : null}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
