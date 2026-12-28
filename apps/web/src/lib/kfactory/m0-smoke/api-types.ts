export type ConfigurationSummary = {
  id: string;
  version: number;
  currentRevisionId: string;
  createdAt: string;
  updatedAt: string;
};

export type ConfigurationSkill = { name: string; text: string };

export type ConfigurationRevision = {
  id: string;
  configurationId: string;
  version: number;
  prompt: string;
  skills: ConfigurationSkill[];
  workflow: {
    decompositionStrategy: string;
    consumerChangePolicy: string;
    documentRoles: string[];
    taskMachine: { version: number };
    unitMachine: { version: number };
  };
};

export type ProfileBinding = {
  configurationId: string;
  profile: { id: string; name: string; created: boolean };
  status: string;
};

export type PublicationResult = {
  configurationId: string;
  revisionId: string;
  profileId: string;
  status: string;
  items: Array<{ kind: string; name: string; id: string }>;
  confirmedRevisionId: string | null;
  confirmedAt: string | null;
  issues: Array<{ kind: string; name: string; reason: string }>;
};

export type ConfigurationJournalEntry = {
  id: string;
  timestamp: string;
  actor: { kind: string; userId: string | null };
  action: string;
  target: string;
  outcome: string;
  configurationId: string;
  revisionId: string;
  version: number;
};

export type ConfigurationJournalPage = {
  entries: ConfigurationJournalEntry[];
  nextCursor: string | null;
};

export type TaskSummary = {
  id: string;
  version: number;
  currentRevisionId: string;
  configurationId: string;
  configurationRevisionId: string;
};

export type TaskMilestone = {
  id: string;
  position: number;
  plan: string | null;
  exitCriteria: string | null;
  outline: boolean;
};

export type TaskChecklistItem = {
  id: string;
  position: number;
  label: string;
  done: boolean;
  completedBy: string | null;
};

export type TaskCondition = {
  condition: string;
  workItemId: string;
  state: string;
};

export type TaskUnit = {
  id: string;
  position: number;
  milestoneId: string | null;
  description: string;
  machineVersion: number;
  state: string;
  version: number;
  checklist: TaskChecklistItem[];
  conditions: TaskCondition[];
};

export type TaskGraph = {
  roots: string[];
  children: Record<string, string[]>;
  prerequisites: Record<string, string[]>;
  joins: string[];
  ready: string[];
};

export type TaskRevisionIndexEntry = {
  id: string;
  version: number;
  configurationId: string;
  configurationRevisionId: string;
};

export type TaskRead = {
  id: string;
  version: number;
  currentRevisionId: string;
  configurationId: string;
  configurationRevisionId: string;
  machineVersion: number;
  taskMachineVersion: number;
  state: string;
  prompt: string;
  milestones: TaskMilestone[];
  units: TaskUnit[];
  graph: TaskGraph;
  revisions: TaskRevisionIndexEntry[];
};

export type TaskChange = {
  kind: string;
  id?: string;
  action: string;
  fields?: string[];
};

export type TaskPreview = {
  changed: boolean;
  proposedVersion: number;
  changes: TaskChange[];
  graph: TaskGraph;
};

export type WaitingReason = {
  kind: string;
  conditionId?: string;
  condition?: string;
  workItemId?: string;
  status?: string;
  reason?: string | null;
  documentId?: string;
  requiredAction?: string;
  pinnedPublicationVersion?: number;
  latestPublicationVersion?: number;
};

export type TransitionTargetRead = {
  target: { kind: string; unitId?: string };
  state: string;
  version: number;
  terminal: boolean;
  graphReady: boolean;
  readyTransitions: string[];
  commandEdges: string[];
  waitingReasons: WaitingReason[];
  dependencyWaitingReasons: Array<{ workItemId: string }>;
  drift: Array<{
    blocking: boolean;
    requiredAction: string;
    pinnedPublicationVersion: number;
    latestPublicationVersion: number;
  }>;
  assertions: Array<{
    version: number;
    asserted: boolean;
    simulation?: Record<string, unknown> | null;
  }>;
};

export type TaskTransitionsRead = {
  version: number;
  readyUnits: string[];
  task: TransitionTargetRead;
  units: TransitionTargetRead[];
};

export type TransitionResult = {
  fired: boolean;
  taskId: string;
  taskVersion: number;
  taskRevisionId: string;
  state: string;
  unitId?: string | null;
  unitVersion?: number | null;
  reason?: string;
};

export type AssertionResult = {
  id: string;
  conditionId: string;
  asserted: boolean;
  version: number;
  namespace: string;
  taskVersion: number;
  simulation: Record<string, unknown> | null;
};

export type DocumentRevisionSummary = {
  id: string;
  version: number;
  role: string | null;
  mediaType: string;
  createdBy: string;
  createdAt: string;
};

export type DocumentSummary = {
  id: string;
  taskId: string;
  scope: 'task' | 'unit' | 'milestone';
  unitId: string | null;
  milestoneId?: string;
  name: string;
  version: number;
  currentRevision: DocumentRevisionSummary;
  retiredAt: string | null;
};

export type DocumentRead = DocumentSummary & {
  revisions: DocumentRevisionSummary[];
  content: string;
};

export type DocumentRevisionRead = {
  id: string;
  documentId: string;
  taskId: string;
  version: number;
  role: string | null;
  mediaType: string;
  content: string;
};

export type MessageSummary = {
  id: string;
  taskId: string;
  kind: string;
  actor: { kind: string; userId?: string };
  sourceUnitId: string | null;
  targetUnitId: string | null;
  replyToMessageId: string | null;
  threadId: string;
  documentId: string | null;
  documentRevisionId: string | null;
  version: number;
  createdAt: string;
};

export type MessageRead = MessageSummary & { body: string };

export type PublicationSummary = {
  id: string;
  taskId: string;
  producerUnitId: string;
  documentId: string;
  documentName: string;
  documentScope: 'task' | 'unit';
  documentUnitId: string | null;
  documentRetiredAt: string | null;
  version: number;
  revision: {
    id: string;
    documentId: string;
    version: number;
    role: string | null;
    mediaType: string;
  };
  supersedesPublicationId: string | null;
  acceptance: {
    accepted: boolean;
    status: string;
    version: number;
    decidedAt: string | null;
    decidedBy: string | null;
  };
};

export type PublicationDetail = PublicationSummary & {
  acceptanceHistory: Array<{
    id: string;
    action: string;
    actor: string;
    version: number;
    createdAt: string;
  }>;
};

export type AcceptanceDecision = {
  publicationId: string;
  acceptance: PublicationSummary['acceptance'];
  receipt: { id: string; action: string; actor: string; version: number; createdAt: string };
};

export type Consumption = {
  id: string;
  taskId: string;
  consumerUnitId: string;
  publicationId: string;
  publicationVersion: number;
  producerUnitId: string;
  documentId: string;
  documentName: string;
  documentScope: 'task' | 'unit';
  documentUnitId: string | null;
  documentRetiredAt: string | null;
  documentRevisionId: string;
  documentRevisionVersion: number;
  documentRevisionRole: string | null;
  documentRevisionMediaType: string;
  version: number;
  attemptId: string | null;
  createdBy: string;
  createdAt: string;
};

export type ConsumptionSummary = Consumption & { current: boolean };

export type ConsumerDrift = {
  consumerUnitId: string;
  affected: boolean;
  relation: string;
  requiredAction: string;
  acknowledged: boolean;
  acknowledgment: unknown;
  consumption: Consumption;
  pinned: {
    publicationId: string;
    publicationVersion: number;
    documentId: string;
    documentRevisionId: string;
    documentRevisionVersion: number;
  };
  target: {
    publicationId: string;
    publicationVersion: number;
    documentId: string;
    documentRevisionId: string;
    documentRevisionVersion: number;
  };
};

export type ConsumersResult = {
  publication: PublicationSummary;
  policy: string;
  consumers: ConsumerDrift[];
  affectedCount: number;
};

export type HandoffRevisionSummary = {
  id: string;
  handoffId: string;
  taskId: string;
  producerUnitId: string;
  version: number;
  kind: string;
  attemptId: string | null;
  outputPublicationIds: string[];
  implementationRefs: Array<{ kind: string; value: string }>;
  createdBy: string;
  createdAt: string;
};

export type HandoffSummary = {
  id: string;
  taskId: string;
  producerUnitId: string;
  version: number;
  currentRevision: HandoffRevisionSummary;
  createdAt: string;
  updatedAt: string;
};

export type HandoffRevision = HandoffRevisionSummary & {
  summary: string;
  notes: string;
  outputs: PublicationSummary[];
};

export type HandoffRead = Omit<HandoffSummary, 'currentRevision'> & {
  currentRevision: HandoffRevision;
  revisions: HandoffRevisionSummary[];
};

export type DiscoveryRead = {
  taskId: string;
  unitId: string;
  handoff: HandoffSummary | null;
  revisions: HandoffRevisionSummary[];
  dependencies: Array<{
    unitId: string;
    expectedState: string;
    handoff: HandoffSummary | null;
    outputs: PublicationSummary[];
  }>;
  unitResults: Array<{
    unitId: string;
    handoff: HandoffSummary | null;
    outputs: PublicationSummary[];
  }>;
};

export type ContextLink = {
  id: string;
  taskId: string;
  sourceUnitId: string;
  targetKind: 'unit' | 'artifact';
  targetUnitId: string | null;
  targetPublicationId: string | null;
  targetDocumentId: string | null;
  targetDocumentRevisionId: string | null;
  createdBy: string;
  createdAt: string;
};

export type JournalEntry = {
  id: string;
  timestamp: string;
  actor: { kind: string; userId: string | null };
  action: string;
  target: string;
  outcome: string;
  version: number | null;
};

export type JournalPage = {
  entries: JournalEntry[];
  nextCursor: string | null;
};
