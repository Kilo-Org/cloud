'use client';

import { useState, useMemo, useEffect, useRef } from 'react';
import dynamic from 'next/dynamic';
import { useRouter, useSearchParams } from 'next/navigation';
import AdminPage from '@/app/admin/components/AdminPage';
import { BreadcrumbItem, BreadcrumbPage } from '@/components/ui/breadcrumb';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Skeleton } from '@/components/ui/skeleton';
import { MessageBubble as V1MessageBubble } from '@/components/cloud-agent/MessageBubble';
import { MessageErrorBoundary as V1MessageErrorBoundary } from '@/components/cloud-agent/MessageErrorBoundary';
import { convertToCloudMessages } from '@/components/cloud-agent-next/legacy-session-types';
import { CloudReadOnlyThread } from '@/components/cloud-agent-next/assistant-ui/CloudThread';
import { CloudMessage as V2Message } from '@/components/cloud-agent-next/assistant-ui/CloudMessage';
import { useCloudMessagePresentation } from '@/components/cloud-agent-next/assistant-ui/cloud-presentation-context';
import { MessageErrorBoundary as V2MessageErrorBoundary } from '@/components/cloud-agent-next/MessageErrorBoundary';
import {
  formatSessionCost,
  isRenderableSessionCost,
} from '@/components/cloud-agent-next/session-cost-breakdown';
import { isNewSession } from '@/lib/cloud-agent/session-type';
import {
  useAdminSessionTrace,
  useAdminSessionContainerTelemetry,
  useAdminSessionMessages,
  useAdminApiConversationHistory,
  useAdminResolveCloudAgentSession,
} from '@/app/admin/api/session-traces/hooks';
import {
  Search,
  User,
  Calendar,
  Globe,
  GitBranch,
  Loader2,
  Download,
  Server,
  Tag,
  DollarSign,
} from 'lucide-react';
import type { CloudMessage, Message } from '@/components/cloud-agent/types';
import type { StoredMessage } from '@/components/cloud-agent-next/types';
import { useAdminPermissions } from '@/app/admin/useAdminPermissions';
import {
  KILO_SESSION_ID_PREFIX,
  LOWERCASE_UUID_PATTERN,
  RETIRED_CLOUD_AGENT_SESSION_PREFIXES,
  WORKSPACE_SESSION_ID_PREFIX,
} from '@kilocode/session-ingest-contracts';

const SessionContainerTelemetryContent = dynamic(
  () =>
    import('./SessionContainerTelemetry').then(module => module.SessionContainerTelemetryContent),
  { ssr: false, loading: () => <Skeleton className="h-64 w-full" /> }
);

const UUID_REGEX = new RegExp(`^${LOWERCASE_UUID_PATTERN}$`, 'i');
const CLOUD_AGENT_SESSION_PREFIXES = [
  WORKSPACE_SESSION_ID_PREFIX,
  ...RETIRED_CLOUD_AGENT_SESSION_PREFIXES,
] as const;

function isCloudAgentSessionId(value: string): boolean {
  return CLOUD_AGENT_SESSION_PREFIXES.some(prefix => value.startsWith(prefix));
}

const INVALID_SESSION_ID_MESSAGE =
  'Invalid session ID. Expected a UUID, a v2 ID (ses_...), or a cloud agent session ID (agent_... or workspace_...)';

type ParsedSessionId =
  | { kind: 'empty'; value: null }
  | { kind: 'invalid'; value: string }
  | { kind: 'cloud-agent'; value: string }
  | { kind: 'direct'; value: string };

function parseSessionIdParam(value: string | null): ParsedSessionId {
  if (!value) {
    return { kind: 'empty', value: null };
  }

  if (isCloudAgentSessionId(value)) {
    return { kind: 'cloud-agent', value };
  }

  if (UUID_REGEX.test(value) || value.startsWith(KILO_SESSION_ID_PREFIX)) {
    return { kind: 'direct', value };
  }

  return { kind: 'invalid', value };
}

function formatModelLabel(providerId: unknown, modelId: unknown): string | null {
  if (typeof providerId !== 'string' || typeof modelId !== 'string') {
    return null;
  }

  const provider = providerId.trim();
  const model = modelId.trim();

  if (!provider || !model) {
    return null;
  }

  return `${provider}/${model}`;
}

function getV2MessageModelLabel(message: StoredMessage): string | null {
  if (message.info.role === 'user') {
    const model = message.info.model;
    if (!model) {
      return null;
    }

    return formatModelLabel(model.providerID, model.modelID);
  }

  return formatModelLabel(message.info.providerID, message.info.modelID);
}

function V2TraceMessage() {
  const presentation = useCloudMessagePresentation();
  const message = presentation.sources[0];
  const model = message?.info.role === 'user' ? getV2MessageModelLabel(message) : null;
  return (
    <V2MessageErrorBoundary>
      <div className="mb-2 space-y-1 last:mb-0">
        {model && (
          <div className="text-muted-foreground flex items-center gap-2 px-3 text-xs">
            <span className="font-medium">Model:</span>
            <code className="bg-muted rounded px-1 py-0.5 font-mono">{model}</code>
          </div>
        )}
        <V2Message />
      </div>
    </V2MessageErrorBoundary>
  );
}

function convertToMessage(cloudMessage: CloudMessage): Message & {
  say?: string;
  ask?: string;
  metadata?: Record<string, unknown>;
  partial?: boolean;
} {
  const content = cloudMessage.text || cloudMessage.content || '';
  const timestamp = new Date(cloudMessage.ts).toISOString();
  const role =
    cloudMessage.type === 'user' ? 'user' : cloudMessage.type === 'system' ? 'system' : 'assistant';

  return {
    role,
    content,
    timestamp,
    toolExecutions: cloudMessage.toolExecutions,
    say: cloudMessage.say,
    ask: cloudMessage.ask,
    metadata: cloudMessage.metadata,
    partial: false,
  };
}

export function SessionTraceViewer() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const sessionIdFromUrl = searchParams.get('sessionId');
  const parsedSessionId = useMemo(() => parseSessionIdParam(sessionIdFromUrl), [sessionIdFromUrl]);
  const searchedSessionId = parsedSessionId.kind === 'direct' ? parsedSessionId.value : null;
  const pendingAgentId = parsedSessionId.kind === 'cloud-agent' ? parsedSessionId.value : null;

  const [inputValue, setInputValue] = useState(sessionIdFromUrl ?? '');
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [resolvedFromAgent, setResolvedFromAgent] = useState<{
    agentId: string;
    sessionId: string;
  } | null>(null);
  const permissions = useAdminPermissions();
  const canViewSessions = permissions.canViewSessions;

  const latestRequestedSessionIdRef = useRef<string | null>(sessionIdFromUrl ?? null);

  useEffect(() => {
    latestRequestedSessionIdRef.current = sessionIdFromUrl ?? null;
    setInputValue(sessionIdFromUrl ?? '');
    setSubmitError(null);
  }, [sessionIdFromUrl]);

  const resolveQuery = useAdminResolveCloudAgentSession(pendingAgentId, canViewSessions);

  useEffect(() => {
    const resolved = resolveQuery.data?.session_id;
    if (!pendingAgentId || !resolved) return;
    // Ignore in-flight resolutions for a session the user has already searched away from.
    if (latestRequestedSessionIdRef.current !== pendingAgentId) return;
    setResolvedFromAgent({ agentId: pendingAgentId, sessionId: resolved });
    router.replace(`/admin/session-traces?sessionId=${encodeURIComponent(resolved)}`);
  }, [pendingAgentId, resolveQuery.data?.session_id, router]);

  const validationError =
    submitError ?? (parsedSessionId.kind === 'invalid' ? INVALID_SESSION_ID_MESSAGE : null);

  const sessionQuery = useAdminSessionTrace(searchedSessionId, canViewSessions);
  const cloudAgentSessionIdentity = sessionQuery.data
    ? (sessionQuery.data.cloud_agent_session_id ??
      ('cloud_agent_session_scope_id' in sessionQuery.data
        ? sessionQuery.data.cloud_agent_session_scope_id
        : null))
    : null;
  const containerTelemetryQuery = useAdminSessionContainerTelemetry(
    searchedSessionId,
    canViewSessions && !!cloudAgentSessionIdentity
  );
  const messagesQuery = useAdminSessionMessages(searchedSessionId, canViewSessions);
  const apiHistoryQuery = useAdminApiConversationHistory(searchedSessionId, canViewSessions);

  const handleSearch = () => {
    const trimmed = inputValue.trim();
    if (!trimmed) {
      setSubmitError('Please enter a session ID');
      return;
    }

    if (parseSessionIdParam(trimmed).kind === 'invalid') {
      setSubmitError(INVALID_SESSION_ID_MESSAGE);
      return;
    }

    setSubmitError(null);
    latestRequestedSessionIdRef.current = trimmed;
    router.replace(`/admin/session-traces?sessionId=${encodeURIComponent(trimmed)}`);
  };

  const downloadJson = (data: unknown, filename: string) => {
    const jsonStr = JSON.stringify(data, null, 2);
    const blob = new Blob([jsonStr], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const handleDownloadSessionTrace = () => {
    if (sessionQuery.data) {
      downloadJson(sessionQuery.data, `session-trace-${searchedSessionId}.json`);
    }
  };

  const handleDownloadMessages = () => {
    if (messagesQuery.data?.messages) {
      downloadJson(messagesQuery.data.messages, `session-messages-${searchedSessionId}.json`);
    }
  };

  const handleDownloadApiHistory = () => {
    if (apiHistoryQuery.data?.history) {
      downloadJson(
        apiHistoryQuery.data.history,
        `api-conversation-history-${searchedSessionId}.json`
      );
    }
  };

  const isV2 = searchedSessionId ? isNewSession(searchedSessionId) : false;

  const v1Messages = useMemo(() => {
    if (!messagesQuery.data?.messages || messagesQuery.data.format === 'v2') return [];
    const cloudMessages = convertToCloudMessages(
      messagesQuery.data.messages as Array<Record<string, unknown>>
    );
    return cloudMessages.map(convertToMessage);
  }, [messagesQuery.data]);

  const v2Messages = useMemo(() => {
    if (!messagesQuery.data?.messages || messagesQuery.data.format !== 'v2') return [];
    // Server-side Zod validates minimal shape; full StoredMessage structure is
    // guaranteed by the session-ingest worker that originally created the data.
    return messagesQuery.data.messages as unknown as StoredMessage[];
  }, [messagesQuery.data]);

  const v2MessageGroups = useMemo(() => v2Messages.map(message => [message]), [v2Messages]);

  const messageCount = isV2 ? v2Messages.length : v1Messages.length;
  const incompleteMessageCount =
    messagesQuery.data && 'incompleteMessageCount' in messagesQuery.data
      ? (messagesQuery.data.incompleteMessageCount ?? 0)
      : 0;

  const v2SummaryModel = useMemo(() => {
    for (let index = v2Messages.length - 1; index >= 0; index -= 1) {
      const modelLabel = getV2MessageModelLabel(v2Messages[index]);
      if (modelLabel) {
        return modelLabel;
      }
    }

    return null;
  }, [v2Messages]);
  const latestContainerInterval = containerTelemetryQuery.data?.info?.intervals.at(-1);

  const breadcrumbs = (
    <BreadcrumbItem>
      <BreadcrumbPage>Session Traces</BreadcrumbPage>
    </BreadcrumbItem>
  );

  if (!permissions.isPermissionResolved && !permissions.isError) {
    return (
      <AdminPage breadcrumbs={breadcrumbs}>
        <Card>
          <CardContent className="text-muted-foreground py-8 text-center text-sm">
            Checking session viewing access...
          </CardContent>
        </Card>
      </AdminPage>
    );
  }

  if (!canViewSessions) {
    return (
      <AdminPage breadcrumbs={breadcrumbs}>
        <Card>
          <CardHeader>
            <CardTitle>Session viewing access required</CardTitle>
            <CardDescription>
              Ask a superadmin to grant Session viewer permission on the Admins page.
            </CardDescription>
          </CardHeader>
        </Card>
      </AdminPage>
    );
  }

  return (
    <AdminPage breadcrumbs={breadcrumbs}>
      <div className="flex w-full flex-col gap-6">
        <Card>
          <CardHeader>
            <CardTitle>Session Trace Viewer</CardTitle>
            <CardDescription>
              Enter a CLI session ID (UUID or ses_...) or a cloud agent session ID (agent_... or
              workspace_...) to view the full session trace
            </CardDescription>
          </CardHeader>
          <CardContent>
            <div className="flex gap-2">
              <Input
                placeholder="e.g., 550e8400-e29b-41d4-a716-446655440000, ses_abc123..., agent_..., or workspace_..."
                value={inputValue}
                onChange={e => setInputValue(e.target.value)}
                onKeyDown={e => e.key === 'Enter' && handleSearch()}
                className="font-mono"
              />
              <Button
                onClick={handleSearch}
                disabled={sessionQuery.isLoading || resolveQuery.isLoading}
              >
                {sessionQuery.isLoading || resolveQuery.isLoading ? (
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                ) : (
                  <Search className="mr-2 h-4 w-4" />
                )}
                {resolveQuery.isLoading
                  ? 'Resolving...'
                  : sessionQuery.isLoading
                    ? 'Loading...'
                    : 'Search'}
              </Button>
            </div>
            {validationError && <p className="mt-2 text-sm text-red-500">{validationError}</p>}
          </CardContent>
        </Card>

        {pendingAgentId && resolveQuery.isError && (
          <Alert variant="destructive">
            <AlertDescription>
              {resolveQuery.error?.message || 'Could not resolve cloud agent session ID'}
            </AlertDescription>
          </Alert>
        )}

        {resolvedFromAgent &&
          parsedSessionId.kind === 'direct' &&
          resolvedFromAgent.sessionId === parsedSessionId.value && (
            <Alert>
              <AlertDescription>
                Resolved from cloud agent session{' '}
                <code className="bg-muted rounded px-1 py-0.5 font-mono text-sm">
                  {resolvedFromAgent.agentId}
                </code>
              </AlertDescription>
            </Alert>
          )}

        {sessionQuery.isError && (
          <Alert variant="destructive">
            <AlertDescription>
              {sessionQuery.error?.message || 'Session not found'}
            </AlertDescription>
          </Alert>
        )}

        {sessionQuery.data && (
          <Card>
            <CardHeader>
              <div className="flex items-center justify-between">
                <CardTitle>Session Details</CardTitle>
                <Button variant="outline" size="sm" onClick={handleDownloadSessionTrace}>
                  <Download className="mr-2 h-4 w-4" />
                  Download JSON
                </Button>
              </div>
            </CardHeader>
            <CardContent className="grid gap-4 md:grid-cols-2">
              <div className="flex items-center gap-2">
                <User className="text-muted-foreground h-4 w-4" />
                <span className="text-sm">
                  {sessionQuery.data.user?.name || 'Unknown'} (
                  {sessionQuery.data.user?.email || sessionQuery.data.kilo_user_id})
                </span>
              </div>
              <div className="flex items-center gap-2">
                <span className="text-sm font-medium">Title:</span>
                <span className="text-sm">{sessionQuery.data.title || 'Untitled'}</span>
              </div>
              <div className="flex items-center gap-2">
                <Globe className="text-muted-foreground h-4 w-4" />
                <span className="text-sm">{sessionQuery.data.created_on_platform}</span>
              </div>
              {sessionQuery.data.git_url && (
                <div className="flex items-center gap-2">
                  <GitBranch className="text-muted-foreground h-4 w-4" />
                  <span className="font-mono text-sm">{sessionQuery.data.git_url}</span>
                </div>
              )}
              {sessionQuery.data.git_branch && (
                <div className="flex items-center gap-2">
                  <GitBranch className="text-muted-foreground h-4 w-4" />
                  <span className="font-mono text-sm">{sessionQuery.data.git_branch}</span>
                </div>
              )}
              <div className="flex items-center gap-2">
                <Calendar className="text-muted-foreground h-4 w-4" />
                <span className="text-sm">
                  Created: {new Date(sessionQuery.data.created_at).toLocaleString()}
                </span>
              </div>
              <div className="flex items-center gap-2">
                <Calendar className="text-muted-foreground h-4 w-4" />
                <span className="text-sm">
                  Updated: {new Date(sessionQuery.data.updated_at).toLocaleString()}
                </span>
              </div>
              {sessionQuery.data.last_mode && (
                <div className="flex items-center gap-2">
                  <span className="text-sm font-medium">Mode:</span>
                  <span className="text-sm">{sessionQuery.data.last_mode}</span>
                </div>
              )}
              {((isV2 && v2SummaryModel) || (!isV2 && sessionQuery.data.last_model)) && (
                <div className="flex items-center gap-2">
                  <span className="text-sm font-medium">Model:</span>
                  <span className="font-mono text-sm">
                    {isV2 ? v2SummaryModel : sessionQuery.data.last_model}
                  </span>
                </div>
              )}
              {sessionQuery.data.total_cost_microdollars != null &&
                isRenderableSessionCost(sessionQuery.data.total_cost_microdollars / 1_000_000) && (
                  <div className="flex items-center gap-2">
                    <DollarSign className="text-muted-foreground h-4 w-4" />
                    <span className="text-sm">
                      Cost:{' '}
                      <span className="font-mono tabular-nums">
                        {formatSessionCost(sessionQuery.data.total_cost_microdollars / 1_000_000)}
                      </span>
                    </span>
                  </div>
                )}
              {latestContainerInterval?.cloudflareInstanceId && (
                <div className="flex min-w-0 items-center gap-2">
                  <Server className="text-muted-foreground h-4 w-4 shrink-0" />
                  <span className="text-sm font-medium">Container:</span>
                  <span
                    className="truncate font-mono text-sm"
                    title={latestContainerInterval.cloudflareInstanceId}
                  >
                    {latestContainerInterval.cloudflareInstanceId}
                  </span>
                </div>
              )}
              {latestContainerInterval && (
                <div className="flex min-w-0 items-center gap-2">
                  <Tag className="text-muted-foreground h-4 w-4 shrink-0" />
                  <span className="text-sm font-medium">SKU:</span>
                  <span className="truncate text-sm" title={latestContainerInterval.sku.id}>
                    {latestContainerInterval.sku.name}{' '}
                    <span className="text-muted-foreground font-mono">
                      ({latestContainerInterval.sku.id})
                    </span>
                  </span>
                </div>
              )}
            </CardContent>
          </Card>
        )}

        {containerTelemetryQuery.data?.info &&
          containerTelemetryQuery.data.info.intervals.length > 0 && (
            <SessionContainerTelemetryContent
              info={containerTelemetryQuery.data.info}
              metricsQuery={{
                isLoading: false,
                isError: false,
                data: containerTelemetryQuery.data.metrics,
              }}
            />
          )}

        {cloudAgentSessionIdentity && containerTelemetryQuery.isError && (
          <Alert variant="destructive">
            <AlertDescription>
              {containerTelemetryQuery.error?.message || 'Container telemetry failed to load.'}
            </AlertDescription>
          </Alert>
        )}

        {sessionQuery.data && (
          <Card>
            <CardHeader>
              <div className="flex items-center justify-between">
                <CardTitle>Messages ({messageCount})</CardTitle>
                {messagesQuery.data?.messages && (
                  <Button variant="outline" size="sm" onClick={handleDownloadMessages}>
                    <Download className="mr-2 h-4 w-4" />
                    Download JSON
                  </Button>
                )}
              </div>
            </CardHeader>
            <CardContent>
              {incompleteMessageCount > 0 && (
                <p role="status" className="text-muted-foreground mb-2">
                  Transcript incomplete: {incompleteMessageCount}{' '}
                  {incompleteMessageCount === 1 ? 'message has' : 'messages have'} missing content.
                </p>
              )}
              {messagesQuery.isLoading ? (
                <div className="text-muted-foreground flex items-center gap-2">
                  <Loader2 className="h-4 w-4 animate-spin" />
                  <span>Loading messages...</span>
                </div>
              ) : messagesQuery.isError ? (
                <Alert variant="destructive">
                  <AlertDescription>
                    {messagesQuery.error?.message || 'Failed to load session messages'}
                  </AlertDescription>
                </Alert>
              ) : messageCount === 0 ? (
                incompleteMessageCount === 0 && (
                  <p className="text-muted-foreground">No messages in this session</p>
                )
              ) : isV2 ? (
                <div className="space-y-2">
                  <CloudReadOnlyThread
                    messages={v2Messages}
                    messageGroups={v2MessageGroups}
                    messageComponent={V2TraceMessage}
                  />
                </div>
              ) : (
                <div className="space-y-2">
                  {v1Messages.map((msg, index) => (
                    <V1MessageErrorBoundary key={`${msg.role}-${msg.timestamp}-${index}`}>
                      <V1MessageBubble message={msg} isStreaming={false} />
                    </V1MessageErrorBoundary>
                  ))}
                </div>
              )}
            </CardContent>
          </Card>
        )}

        {sessionQuery.data && (
          <Card>
            <CardHeader>
              <div className="flex items-center justify-between">
                <CardTitle>Raw API Conversation History</CardTitle>
                {apiHistoryQuery.data?.history && (
                  <Button variant="outline" size="sm" onClick={handleDownloadApiHistory}>
                    <Download className="mr-2 h-4 w-4" />
                    Download JSON
                  </Button>
                )}
              </div>
            </CardHeader>
            <CardContent>
              {apiHistoryQuery.isLoading ? (
                <div className="text-muted-foreground flex items-center gap-2">
                  <Loader2 className="h-4 w-4 animate-spin" />
                  <span>Loading API conversation history...</span>
                </div>
              ) : !apiHistoryQuery.data?.history ? (
                <p className="text-muted-foreground">No API conversation history available</p>
              ) : (
                <p className="text-muted-foreground text-sm">
                  Raw API conversation history available for download
                </p>
              )}
            </CardContent>
          </Card>
        )}
      </div>
    </AdminPage>
  );
}
