export type SmokeActorKey = 'a' | 'b' | 'ungranted' | 'superadmin';

export type SmokeRequiredActorKey = Exclude<SmokeActorKey, 'superadmin'>;

export type SmokeTokenSource = 'env' | 'file';

export type SmokeActorConfig = {
  key: SmokeActorKey;
  token: string | null;
  tokenSource: SmokeTokenSource | null;
  storageStateFile: string | null;
};

export type SmokeConfig = {
  baseUrl: string;
  organizationXId: string;
  organizationYId: string;
  actors: Record<SmokeActorKey, SmokeActorConfig>;
  freshActorTokenA: string | null;
  connectProfileId: string | null;
  deploymentSha: string | null;
  schemaMigrations: number | null;
  skillVersion: string;
  skillVersionNumber: number;
  reportDir: string;
  localAiModel: string | null;
  localAiCommand: string;
  maxRetries: number;
};

export type SmokeScope = { kind: 'personal' } | { kind: 'organization'; organizationId: string };

export type SmokeWorkspaceKey =
  | 'a-personal'
  | 'a-x'
  | 'a-y'
  | 'b-personal'
  | 'b-x'
  | 'b-y'
  | 'ungranted-personal'
  | 'ungranted-x'
  | 'superadmin-personal'
  | 'superadmin-x';

export type SmokeEvidenceValue =
  | string
  | number
  | boolean
  | null
  | SmokeEvidenceValue[]
  | { [key: string]: SmokeEvidenceValue };

export type SmokeEvidence = Record<string, SmokeEvidenceValue>;

export type SmokeCaseOutcome = 'passed' | 'failed' | 'blocked' | 'skipped';

export type SmokeCasePhase = 'api' | 'verify' | 'local' | 'local-ai' | 'browser';

export type SmokeCaseResult = {
  id: string;
  phase: SmokeCasePhase;
  area: string;
  title: string;
  expected: string;
  actual: string;
  outcome: SmokeCaseOutcome;
  retries: number;
  failureEvidence: string | null;
  details: SmokeEvidence | null;
};

export type SmokeResourceKind =
  | 'configuration'
  | 'task'
  | 'document'
  | 'publication'
  | 'handoff'
  | 'message'
  | 'assertion'
  | 'profile'
  | 'context-link'
  | 'other';

export type SmokeCleanupResource = {
  workspaceKey: SmokeWorkspaceKey;
  kind: SmokeResourceKind;
  id: string;
  label: string | null;
};

export type SmokeOperatorFollowUp = {
  id: string;
  description: string;
  verifyCommand: string;
};

export type SmokeMilestoneManifest = {
  id: string;
  plan: string | null;
  exitCriteria: string | null;
  outline: boolean;
};

export type SmokeChecklistItemManifest = {
  id: string;
  label: string;
  done: boolean;
};

export type SmokeUnitManifest = {
  id: string;
  milestoneId: string | null;
  description: string;
  state: string;
  version: number;
  checklist: SmokeChecklistItemManifest[];
  conditions: string[];
};

export type SmokeDocumentRevisionManifest = {
  revisionId: string;
  version: number;
  content: string;
  role: string | null;
  mediaType: string;
};

export type SmokeDocumentManifest = {
  id: string;
  name: string;
  scope: 'task' | 'milestone' | 'unit';
  scopeId: string | null;
  role: string | null;
  mediaType: string;
  version: number;
  retiredAt: string | null;
  current: SmokeDocumentRevisionManifest;
  historical: SmokeDocumentRevisionManifest[];
};

export type SmokeHandoffRevisionManifest = {
  revisionId: string;
  version: number;
  kind: string;
  summary: string;
  notes: string;
  outputPublicationIds: string[];
};

export type SmokeHandoffManifest = {
  id: string;
  unitId: string;
  version: number;
  current: SmokeHandoffRevisionManifest;
  historical: SmokeHandoffRevisionManifest[];
};

export type SmokeMessageManifest = {
  id: string;
  kind: string;
  body: string;
  replyToMessageId: string | null;
  threadId: string;
  sourceUnitId: string | null;
  targetUnitId: string | null;
};

export type SmokeWaitingReasonManifest = {
  kind: string;
  conditionId: string | null;
  status: string | null;
  reason: string | null;
};

export type SmokeTransitionTargetManifest = {
  target: { kind: 'task' } | { kind: 'unit'; unitId: string };
  state: string;
  readyTransitions: string[];
  waitingReasons: SmokeWaitingReasonManifest[];
};

export type SmokeJournalEntryManifest = {
  action: string;
  actorKind: string | null;
  actorUserId: string | null;
  version: number | null;
};

export type SmokeTaskManifest = {
  id: string;
  label: string;
  workspaceKey: SmokeWorkspaceKey;
  version: number;
  currentRevisionId: string;
  currentPrompt: string;
  currentState: string;
  historical: Array<{
    revisionId: string;
    version: number;
    prompt: string;
    state: string;
    milestones: SmokeMilestoneManifest[];
    units: SmokeUnitManifest[];
  }>;
  milestones: SmokeMilestoneManifest[];
  units: SmokeUnitManifest[];
  documents: SmokeDocumentManifest[];
  handoffs: SmokeHandoffManifest[];
  messages: SmokeMessageManifest[];
  transitions: SmokeTransitionTargetManifest[];
  journalEntries: SmokeJournalEntryManifest[];
  journalNextCursor: string | null;
};

export type SmokeConfigurationRevisionManifest = {
  revisionId: string;
  version: number;
  prompt: string;
  skills: Array<{ name: string; text: string }>;
  workflow: {
    decompositionStrategy: string;
    consumerChangePolicy: string;
    documentRoles: string[];
    taskMachineVersion: number;
    unitMachineVersion: number;
  };
};

export type SmokeConfigurationManifest = {
  id: string;
  label: string;
  workspaceKey: SmokeWorkspaceKey;
  version: number;
  currentRevisionId: string;
  current: SmokeConfigurationRevisionManifest;
  historical: SmokeConfigurationRevisionManifest[];
};

export type SmokeWorkspaceManifest = {
  workspaceKey: SmokeWorkspaceKey;
  scope: SmokeScope;
  viewerPath: string;
  configurations: SmokeConfigurationManifest[];
  tasks: SmokeTaskManifest[];
  deniedTaskIds: string[];
  deniedConfigurationIds: string[];
};

export type SmokeManifest = {
  version: 1;
  runId: string;
  createdAt: string;
  baseUrl: string;
  skillVersion: string;
  deploymentSha: string | null;
  schemaMigrations: number | null;
  organizations: { x: string; y: string };
  workspaces: Partial<Record<SmokeWorkspaceKey, SmokeWorkspaceManifest>>;
};

export type SmokePhaseStatus = {
  ranAt: string;
  outcome: 'passed' | 'failed' | 'blocked' | 'partial';
};

export type SmokeRunState = {
  version: 1;
  runId: string;
  createdAt: string;
  updatedAt: string;
  phase: SmokeCasePhase;
  manifest: SmokeManifest;
  cases: SmokeCaseResult[];
  cleanup: SmokeCleanupResource[];
  operatorActions: string[];
  operatorFollowUps: SmokeOperatorFollowUp[];
  phases: Partial<Record<SmokeCasePhase, SmokePhaseStatus>>;
};

export type SmokeBrowserCase = SmokeCaseResult;
