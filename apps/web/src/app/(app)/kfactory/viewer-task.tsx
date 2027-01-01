import type {
  KFactoryArtifactConsumerDrift,
  KFactoryArtifactConsumersResult,
  KFactoryArtifactPublicationSummary,
} from '@/lib/kfactory/artifacts';
import {
  CheckCircle2,
  ChevronRight,
  Circle,
  CircleDashed,
  CircleSlash,
  GitFork,
  X,
} from 'lucide-react';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';
import type {
  KFactoryHandoffRevision,
  KFactoryHandoffRevisionSummary,
  KFactoryHandoffSummary,
} from '@/lib/kfactory/handoffs';
import type { KFactoryMessageSummary } from '@/lib/kfactory/messages';
import type {
  KFactoryTaskGraph,
  KFactoryTaskMilestone,
  KFactoryTaskUnit,
  KFactoryTaskWaitingReason,
} from '@/lib/kfactory/tasks';
import type { KFactoryTaskTransitionsRead } from '@/lib/kfactory/transitions';
import type {
  KFactoryActivity,
  KFactoryViewerHandoffSelection,
  KFactoryViewerMessageSelection,
  KFactoryViewerPagedList,
  KFactoryViewerPublicationEntry,
  KFactoryViewerTaskSelection,
} from './viewer-data';
import { JournalBlock } from './viewer-journal';
import { DependencyDiagram } from './viewer-diagram';
import { FileBrowser } from './viewer-files';
import { TaskProgressBadge } from './viewer-progress';
import { ViewerTabs } from './viewer-tabs';
import {
  CodeText,
  DataCell,
  DataRow,
  DataTable,
  Field,
  Fields,
  InertPre,
  JsonPre,
  Notice,
  Pagination,
  Pill,
  SubSection,
  ViewerLink,
  ViewerTimestamp,
} from './viewer-ui';
import {
  KFACTORY_VIEWER_MESSAGES_VIEWS,
  KFACTORY_VIEWER_TABS,
  buildKFactoryViewerHref,
  clearHandoffHref,
  clearHandoffRevisionHref,
  clearMessageHref,
  configurationHref,
  currentPromptHref,
  handoffHref,
  handoffsCursorHref,
  journalCursorHref,
  messageHref,
  messagesCursorHref,
  messagesViewHref,
  promptRevisionHref,
  publicationsCursorHref,
  taskHref,
  unitHref,
  type KFactoryViewerQuery,
} from './viewer-query';

type TaskTargetRead = KFactoryTaskTransitionsRead['task'];
type PendingEdge = TaskTargetRead['pendingEdges'][number];
type ConditionEvaluation = TaskTargetRead['evidence'][number];
type WaitingReason = TaskTargetRead['waitingReasons'][number];
type DependencyWaitingReason = TaskTargetRead['dependencyWaitingReasons'][number];
type AssertionReference = TaskTargetRead['assertions'][number];
type DriftItem = TaskTargetRead['drift'][number];

function IdList({ ids, emptyLabel = 'none' }: { ids: readonly string[]; emptyLabel?: string }) {
  if (ids.length === 0) {
    return <span className="text-muted-foreground">{emptyLabel}</span>;
  }
  return (
    <span className="flex flex-wrap gap-x-2 gap-y-1">
      {ids.map(id => (
        <CodeText key={id}>{id}</CodeText>
      ))}
    </span>
  );
}

function formatReasonCode(value: string): string {
  return value.replace(/_/g, ' ');
}

function graphWaitingReasons(
  graph: KFactoryTaskGraph,
  unitId: string
): readonly KFactoryTaskWaitingReason[] {
  return Object.hasOwn(graph.waiting, unitId) ? graph.waiting[unitId] : [];
}

function WaitingReasons({ reasons }: { reasons: readonly WaitingReason[] }) {
  if (reasons.length === 0) {
    return <span className="text-muted-foreground">none</span>;
  }
  return (
    <ul className="space-y-2">
      {reasons.map((reason, index) => (
        <li
          key={`${reason.kind}-${index}`}
          className="min-w-0 space-y-1 rounded-md border border-kfactory-warning-border bg-kfactory-warning-surface px-3 py-2"
        >
          {reason.kind === 'condition' ? (
            <>
              <p className="type-body text-kfactory-warning">
                Condition <CodeText>{reason.conditionId}</CodeText> is {reason.status}.
              </p>
              <p className="text-xs text-kfactory-warning">
                <CodeText>{formatReasonCode(reason.reason)}</CodeText>
              </p>
            </>
          ) : reason.kind === 'dependency' ? (
            <>
              <p className="type-body text-kfactory-warning">
                Waiting for <CodeText>{reason.workItemId}</CodeText> to reach {reason.expectedState}{' '}
                (currently {reason.currentState ?? 'unknown'}).
              </p>
              <p className="text-xs text-kfactory-warning">
                Condition <CodeText>{reason.condition}</CodeText> ·{' '}
                <CodeText>{formatReasonCode(reason.reason)}</CodeText>
              </p>
            </>
          ) : (
            <>
              <p className="type-body text-kfactory-warning">
                Drift on <CodeText>{reason.documentId}</CodeText>: pinned publication v
                {reason.pinnedPublicationVersion} → latest v{reason.latestPublicationVersion}.
              </p>
              <p className="text-xs text-kfactory-warning">
                Policy <CodeText>{reason.policy}</CodeText>, required action{' '}
                <CodeText>{reason.requiredAction}</CodeText>, acknowledged{' '}
                {reason.acknowledged ? 'yes' : 'no'} ·{' '}
                <CodeText>{formatReasonCode(reason.reason)}</CodeText>
              </p>
            </>
          )}
        </li>
      ))}
    </ul>
  );
}

function DependencyWaitingReasons({ reasons }: { reasons: readonly DependencyWaitingReason[] }) {
  if (reasons.length === 0) {
    return <span className="text-muted-foreground">none</span>;
  }
  return (
    <ul className="space-y-1">
      {reasons.map((reason, index) => (
        <li key={`${reason.workItemId}-${index}`} className="text-xs break-words">
          Waiting for <CodeText>{reason.workItemId}</CodeText> to reach {reason.expectedState}{' '}
          (currently {reason.currentState ?? 'unknown'}) —{' '}
          <span className="text-muted-foreground">{formatReasonCode(reason.reason)}</span>
        </li>
      ))}
    </ul>
  );
}

function ConditionEvaluations({
  evaluations,
  label,
}: {
  evaluations: readonly ConditionEvaluation[];
  label: string;
}) {
  if (evaluations.length === 0) {
    return <span className="text-muted-foreground">none</span>;
  }
  return (
    <ul className="space-y-2">
      {evaluations.map((evaluation, index) => (
        <li
          key={`${evaluation.conditionId}-${index}`}
          className="min-w-0 rounded-md border border-border bg-surface-raised p-3"
        >
          <Fields>
            <Field label="Condition">
              <CodeText>{evaluation.conditionId}</CodeText>
            </Field>
            <Field label="Implementation">
              <CodeText>{evaluation.implementation}</CodeText>
            </Field>
            <Field label="Status">
              {evaluation.status} ({evaluation.satisfied ? 'satisfied' : 'unsatisfied'})
            </Field>
            <Field label="Reason">{evaluation.reason ?? '—'}</Field>
            <Field label="Bindings">
              <JsonPre
                value={evaluation.bindings}
                label={`${label} condition ${evaluation.conditionId} bindings`}
              />
            </Field>
            <Field label="Evidence">
              <JsonPre
                value={evaluation.evidence}
                label={`${label} condition ${evaluation.conditionId} evidence`}
              />
            </Field>
          </Fields>
        </li>
      ))}
    </ul>
  );
}

function PendingEdgeBlock({ edge }: { edge: PendingEdge }) {
  return (
    <li className="min-w-0 rounded-md border border-border p-3">
      <div className="flex flex-wrap items-center gap-2">
        <h5 className="type-label text-foreground">
          Edge <CodeText>{edge.id}</CodeText>
        </h5>
        <Pill variant="outline">{edge.kind}</Pill>
        <Pill variant={edge.ready ? 'new' : 'warning'}>{edge.ready ? 'ready' : 'not ready'}</Pill>
        <Pill variant="beta">priority {edge.priority}</Pill>
      </div>
      <Fields>
        <Field label="Transition">
          <CodeText>{edge.from}</CodeText> → <CodeText>{edge.to}</CodeText>
        </Field>
        <Field label="Dependency waiting">
          <DependencyWaitingReasons reasons={edge.dependencyWaitingReasons} />
        </Field>
        <Field label="Drift blocking">{edge.driftBlocking ? 'yes' : 'no'}</Field>
        <Field label="Waiting reasons">
          <WaitingReasons reasons={edge.waitingReasons} />
        </Field>
        <Field label="Conditions">
          <ConditionEvaluations evaluations={edge.conditions} label={`edge ${edge.id}`} />
        </Field>
      </Fields>
    </li>
  );
}

function AssertionList({ assertions }: { assertions: readonly AssertionReference[] }) {
  if (assertions.length === 0) {
    return <span className="text-muted-foreground">none</span>;
  }
  return (
    <ul className="space-y-2">
      {assertions.map(assertion => (
        <li
          key={assertion.id}
          className="min-w-0 rounded-md border border-border bg-surface-raised p-3"
        >
          <Fields>
            <Field label="Assertion ID">
              <CodeText>{assertion.id}</CodeText>
            </Field>
            <Field label="Condition">
              <CodeText>{assertion.conditionId}</CodeText>
            </Field>
            <Field label="Asserted">{assertion.asserted ? 'yes' : 'no'}</Field>
            <Field label="Version">{assertion.version}</Field>
            <Field label="Namespace">
              <CodeText>{assertion.namespace}</CodeText>
            </Field>
            <Field label="Simulation">
              {assertion.simulation ? (
                <JsonPre
                  value={assertion.simulation}
                  label={`Assertion ${assertion.id} simulation`}
                />
              ) : (
                <span className="text-muted-foreground">none</span>
              )}
            </Field>
            <Field label="Created by">
              <CodeText>{assertion.createdBy}</CodeText>
            </Field>
            <Field label="Created">
              <ViewerTimestamp value={assertion.createdAt} />
            </Field>
          </Fields>
        </li>
      ))}
    </ul>
  );
}

function DriftList({ drift }: { drift: readonly DriftItem[] }) {
  if (drift.length === 0) {
    return <span className="text-muted-foreground">none</span>;
  }
  return (
    <ul className="space-y-2">
      {drift.map(item => (
        <li
          key={`${item.consumptionId}-${item.documentId}`}
          className="min-w-0 rounded-md border border-border bg-surface-raised p-3"
        >
          <Fields>
            <Field label="Document">
              <CodeText>{item.documentId}</CodeText>
            </Field>
            <Field label="Consumption">
              <CodeText>{item.consumptionId}</CodeText>
            </Field>
            <Field label="Pinned publication">
              <CodeText>{item.pinnedPublicationId}</CodeText> v{item.pinnedPublicationVersion}
            </Field>
            <Field label="Latest publication">
              <CodeText>{item.latestPublicationId}</CodeText> v{item.latestPublicationVersion}
            </Field>
            <Field label="Policy">
              <CodeText>{item.policy}</CodeText>
            </Field>
            <Field label="Required action">
              <CodeText>{item.requiredAction}</CodeText>
            </Field>
            <Field label="Acknowledged">{item.acknowledged ? 'yes' : 'no'}</Field>
            <Field label="Blocking">{item.blocking ? 'yes' : 'no'}</Field>
            <Field label="Reason">{item.reason ?? '—'}</Field>
          </Fields>
        </li>
      ))}
    </ul>
  );
}

function TargetReadBlock({ label, read }: { label: string; read: TaskTargetRead }) {
  const targetLabel = read.target.kind === 'unit' ? `unit ${read.target.unitId}` : 'task';
  return (
    <article className="min-w-0 space-y-3 rounded-md border border-border p-3">
      <div className="flex flex-wrap items-center gap-2">
        <h4 className="type-label text-foreground">
          {label} <CodeText>{targetLabel}</CodeText>
        </h4>
        <Pill variant="secondary">state {read.state}</Pill>
        <Pill variant={read.terminal ? 'beta' : 'outline'}>
          {read.terminal ? 'terminal' : 'not terminal'}
        </Pill>
        <Pill variant={read.graphReady ? 'new' : 'warning'}>
          {read.graphReady ? 'graph ready' : 'graph waiting'}
        </Pill>
      </div>
      <Fields>
        <Field label="Machine version">{read.machineVersion}</Field>
        <Field label="Version">{read.version}</Field>
        <Field label="Ready transitions">
          <IdList ids={read.readyTransitions} />
        </Field>
        <Field label="Command edges">
          <IdList ids={read.commandEdges} />
        </Field>
        <Field label="Dependency waiting">
          <DependencyWaitingReasons reasons={read.dependencyWaitingReasons} />
        </Field>
        <Field label="Waiting reasons">
          <WaitingReasons reasons={read.waitingReasons} />
        </Field>
        <Field label="Evidence">
          <ConditionEvaluations evaluations={read.evidence} label={`${label} evidence`} />
        </Field>
        <Field label="Assertions">
          <AssertionList assertions={read.assertions} />
        </Field>
        <Field label="Drift">
          <DriftList drift={read.drift} />
        </Field>
      </Fields>
      <div className="space-y-2">
        <h5 className="type-label text-foreground">Pending edges</h5>
        {read.pendingEdges.length === 0 ? (
          <p className="type-body text-muted-foreground">No pending edges.</p>
        ) : (
          <ul className="space-y-2">
            {read.pendingEdges.map(edge => (
              <PendingEdgeBlock key={edge.id} edge={edge} />
            ))}
          </ul>
        )}
      </div>
    </article>
  );
}

function GraphBlock({
  graph,
  unitHref,
}: {
  graph: KFactoryTaskGraph;
  unitHref?: (id: string) => string;
}) {
  const waitingEntries = Object.entries(graph.waiting);
  return (
    <Fields>
      <Field label="Roots">
        <IdList ids={graph.roots} />
      </Field>
      <Field label="Ready units">
        <IdList ids={graph.ready} />
      </Field>
      <Field label="Joins">
        <IdList ids={graph.joins} />
      </Field>
      <Field label="Prerequisites">
        {Object.keys(graph.prerequisites).length === 0 ? (
          <span className="text-muted-foreground">none</span>
        ) : (
          <ul className="space-y-1">
            {Object.entries(graph.prerequisites).map(([unitId, prerequisites]) => (
              <li key={unitId} className="text-xs break-words">
                <CodeText>{unitId}</CodeText>: <IdList ids={prerequisites} />
              </li>
            ))}
          </ul>
        )}
      </Field>
      <Field label="Waiting units">
        {waitingEntries.length === 0 ? (
          <span className="text-muted-foreground">none</span>
        ) : (
          <ul className="space-y-2">
            {waitingEntries.map(([unitId, reasons]) => (
              <li key={unitId} className="min-w-0 space-y-1 text-xs">
                {unitHref ? (
                  <ViewerLink href={unitHref(unitId)} ariaLabel={`Open waiting unit ${unitId}`}>
                    {unitId}
                  </ViewerLink>
                ) : (
                  <CodeText>{unitId}</CodeText>
                )}
                <ul className="space-y-0.5">
                  {reasons.map((reason, index) => (
                    <li
                      key={`${reason.workItemId}-${reason.expectedState}-${index}`}
                      className="break-words text-kfactory-warning"
                    >
                      Waiting for {reason.workItemId} to reach {reason.expectedState} (currently{' '}
                      {reason.currentState ?? 'unknown'})
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        )}
      </Field>
    </Fields>
  );
}

function UnitBlock({ unit }: { unit: KFactoryTaskUnit }) {
  return (
    <article className="min-w-0 space-y-3 rounded-md border border-border bg-surface-raised p-3">
      <div className="flex flex-wrap items-center gap-2">
        <h5 className="type-label text-foreground">
          Unit <CodeText>{unit.id}</CodeText>
        </h5>
        <Pill variant="secondary">state {unit.state}</Pill>
        <Pill variant="beta">version {unit.version}</Pill>
        <Pill variant="outline">machine v{unit.machineVersion}</Pill>
        <Pill variant="outline">position {unit.position}</Pill>
      </div>
      <Fields>
        <Field label="Description">
          <InertPre text={unit.description} label={`Unit ${unit.id} description`} />
        </Field>
        <Field label="Checklist">
          {unit.checklist.length === 0 ? (
            <span className="text-muted-foreground">No checklist items.</span>
          ) : (
            <ul className="space-y-1">
              {unit.checklist.map(item => (
                <li key={item.id} className="flex flex-wrap items-start gap-2 text-xs">
                  <Pill variant={item.done ? 'new' : 'outline'}>{item.done ? 'done' : 'open'}</Pill>
                  <span className="min-w-0 break-words">{item.label}</span>
                  <CodeText>{item.id}</CodeText>
                  {item.completedBy ? <CodeText>{item.completedBy}</CodeText> : null}
                  {item.completedAt ? <ViewerTimestamp value={item.completedAt} /> : null}
                </li>
              ))}
            </ul>
          )}
        </Field>
        <Field label="Dependencies">
          {unit.conditions.length === 0 ? (
            <span className="text-muted-foreground">none</span>
          ) : (
            <ul className="space-y-1">
              {unit.conditions.map(condition => (
                <li
                  key={`${condition.condition}:${condition.workItemId}:${condition.state}`}
                  className="text-xs"
                >
                  <CodeText>{condition.condition}</CodeText>{' '}
                  <CodeText>{condition.workItemId}</CodeText> ={' '}
                  <CodeText>{condition.state}</CodeText>
                </li>
              ))}
            </ul>
          )}
        </Field>
      </Fields>
    </article>
  );
}

function SnapshotUnits({
  milestones,
  units,
}: {
  milestones: readonly KFactoryTaskMilestone[];
  units: readonly KFactoryTaskUnit[];
}) {
  const directUnits = units.filter(unit => unit.milestoneId === null);
  const grouped = milestones.map(milestone => ({
    milestone,
    units: units.filter(unit => unit.milestoneId === milestone.id),
  }));

  if (milestones.length === 0 && directUnits.length === 0) {
    return <Notice tone="empty">No work units in this version.</Notice>;
  }

  return (
    <div className="space-y-4">
      {grouped.map(({ milestone, units: milestoneUnits }) => (
        <section key={milestone.id} className="min-w-0 space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <h4 className="type-label text-foreground">
              Milestone <CodeText>{milestone.id}</CodeText>
            </h4>
            <Pill variant="outline">position {milestone.position}</Pill>
            {milestone.outline ? <Pill variant="beta">outline</Pill> : null}
          </div>
          <Fields>
            <Field label="Plan">
              {milestone.plan ? (
                <InertPre text={milestone.plan} label={`Milestone ${milestone.id} plan`} />
              ) : (
                <span className="text-muted-foreground">none</span>
              )}
            </Field>
            <Field label="Exit criteria">
              {milestone.exitCriteria ? (
                <InertPre
                  text={milestone.exitCriteria}
                  label={`Milestone ${milestone.id} exit criteria`}
                />
              ) : (
                <span className="text-muted-foreground">none</span>
              )}
            </Field>
          </Fields>
          {milestoneUnits.length === 0 ? (
            <Notice tone="empty">No work units in this milestone.</Notice>
          ) : (
            <div className="space-y-2">
              {milestoneUnits.map(unit => (
                <UnitBlock key={unit.id} unit={unit} />
              ))}
            </div>
          )}
        </section>
      ))}
      {directUnits.length > 0 ? (
        <section className="min-w-0 space-y-2">
          <h4 className="type-label text-foreground">Direct units</h4>
          <div className="space-y-2">
            {directUnits.map(unit => (
              <UnitBlock key={unit.id} unit={unit} />
            ))}
          </div>
        </section>
      ) : null}
    </div>
  );
}

function PublicationEntryBlock({ entry }: { entry: KFactoryViewerPublicationEntry }) {
  const { publication, consumers } = entry;
  return (
    <article className="min-w-0 space-y-3 rounded-md border border-border p-3">
      <div className="flex flex-wrap items-center gap-2">
        <h4 className="type-label text-foreground">
          Publication <CodeText>{publication.id}</CodeText>
        </h4>
        <Pill variant="beta">version {publication.version}</Pill>
        <Pill variant={publication.acceptance.status === 'accepted' ? 'new' : 'outline'}>
          acceptance {publication.acceptance.status}
        </Pill>
      </div>
      <Fields>
        <Field label="Producer unit">
          <CodeText>{publication.producerUnitId}</CodeText>
        </Field>
        <Field label="Document">
          <span className="break-words">{publication.documentName}</span>{' '}
          <CodeText>{publication.documentId}</CodeText>
        </Field>
        <Field label="Document scope">
          {publication.documentScope}
          {publication.documentUnitId ? (
            <>
              {' '}
              <CodeText>{publication.documentUnitId}</CodeText>
            </>
          ) : null}
        </Field>
        <Field label="Document revision">
          <CodeText>{publication.revision.id}</CodeText> v{publication.revision.version}
          {publication.revision.role ? (
            <>
              {' '}
              role <CodeText>{publication.revision.role}</CodeText>
            </>
          ) : null}
        </Field>
        <Field label="Media type">
          <CodeText>{publication.revision.mediaType}</CodeText>
        </Field>
        <Field label="Acceptance">
          accepted {publication.acceptance.accepted ? 'yes' : 'no'}, status{' '}
          <CodeText>{publication.acceptance.status}</CodeText>, version{' '}
          {publication.acceptance.version}, decided by{' '}
          <CodeText>{publication.acceptance.decidedBy ?? 'nobody'}</CodeText>, decided at{' '}
          {publication.acceptance.decidedAt ? (
            <ViewerTimestamp value={publication.acceptance.decidedAt} />
          ) : (
            '—'
          )}
        </Field>
        <Field label="Supersedes">
          {publication.supersedesPublicationId ? (
            <CodeText>{publication.supersedesPublicationId}</CodeText>
          ) : (
            <span className="text-muted-foreground">none</span>
          )}
        </Field>
        <Field label="Created">
          <CodeText>{publication.createdBy}</CodeText> at{' '}
          <ViewerTimestamp value={publication.createdAt} />
        </Field>
        <Field label="Document retired">
          {publication.documentRetiredAt ? (
            <ViewerTimestamp value={publication.documentRetiredAt} />
          ) : (
            <span className="text-muted-foreground">no</span>
          )}
        </Field>
      </Fields>

      <div className="space-y-2">
        <h5 className="type-label text-foreground">Consumer drift</h5>
        <ConsumerDrift consumers={consumers} />
      </div>
    </article>
  );
}

function ConsumerDrift({ consumers }: { consumers: KFactoryArtifactConsumersResult | null }) {
  if (consumers === null) {
    return <Notice tone="stale">Consumer details are unavailable for this publication.</Notice>;
  }
  if (consumers.consumers.length === 0) {
    return (
      <p className="type-body text-muted-foreground">
        No consumer units reference this document yet.
      </p>
    );
  }
  return (
    <div className="min-w-0 space-y-2">
      <Fields>
        <Field label="Policy">
          <CodeText>{consumers.policy}</CodeText>
        </Field>
        <Field label="Affected consumers">{consumers.affectedCount}</Field>
      </Fields>
      <DataTable
        caption="Publication consumers"
        headers={[
          'Consumer',
          'Relation',
          'Required action',
          'Acknowledged',
          'Pinned',
          'Target',
          'Consumption',
        ]}
      >
        {consumers.consumers.map(consumer => (
          <DataRow key={consumer.consumption.id}>
            <DataCell>
              <CodeText>{consumer.consumerUnitId}</CodeText>
              {consumer.affected ? (
                <div className="mt-1">
                  <Pill variant="warning">affected</Pill>
                </div>
              ) : null}
            </DataCell>
            <DataCell>{consumer.relation}</DataCell>
            <DataCell>
              <CodeText>{consumer.requiredAction}</CodeText>
            </DataCell>
            <DataCell>
              {consumer.acknowledged ? 'yes' : 'no'}
              {consumer.acknowledgment ? (
                <div className="mt-1 space-y-0.5 text-xs">
                  <div>
                    by <CodeText>{consumer.acknowledgment.actor}</CodeText>
                  </div>
                  <div>
                    <ViewerTimestamp value={consumer.acknowledgment.createdAt} />
                  </div>
                  <div>
                    publication <CodeText>{consumer.acknowledgment.publicationId}</CodeText> v
                    {consumer.acknowledgment.publicationVersion}
                  </div>
                </div>
              ) : null}
            </DataCell>
            <DataCell>
              <RevisionPointerCell pointer={consumer.pinned} />
            </DataCell>
            <DataCell>
              <RevisionPointerCell pointer={consumer.target} />
            </DataCell>
            <DataCell>
              <div className="text-xs">
                id <CodeText>{consumer.consumption.id}</CodeText>
              </div>
              <div className="text-xs">
                version {consumer.consumption.version}, publication{' '}
                <CodeText>{consumer.consumption.publicationId}</CodeText> v
                {consumer.consumption.publicationVersion}
              </div>
              <div className="text-xs">
                revision <CodeText>{consumer.consumption.documentRevisionId}</CodeText> v
                {consumer.consumption.documentRevisionVersion}
              </div>
              <div className="text-xs">
                by <CodeText>{consumer.consumption.createdBy}</CodeText> at{' '}
                <ViewerTimestamp value={consumer.consumption.createdAt} />
              </div>
              {consumer.consumption.attemptId ? (
                <div className="text-xs">
                  attempt <CodeText>{consumer.consumption.attemptId}</CodeText>
                </div>
              ) : null}
            </DataCell>
          </DataRow>
        ))}
      </DataTable>
    </div>
  );
}

function RevisionPointerCell({ pointer }: { pointer: KFactoryArtifactConsumerDrift['pinned'] }) {
  return (
    <div className="text-xs">
      <div>
        publication <CodeText>{pointer.publicationId}</CodeText> v{pointer.publicationVersion}
      </div>
      <div>
        document <CodeText>{pointer.documentId}</CodeText>
      </div>
      <div>
        revision <CodeText>{pointer.documentRevisionId}</CodeText> v
        {pointer.documentRevisionVersion}
      </div>
    </div>
  );
}

function PublicationsBlock({
  publications,
  query,
  basePath = '/kfactory',
}: {
  publications: KFactoryViewerPagedList<KFactoryViewerPublicationEntry>;
  query: KFactoryViewerQuery;
  basePath?: string;
}) {
  return (
    <div className="space-y-3">
      {publications.items.length === 0 ? (
        <Notice tone="empty">No publications recorded for this plan.</Notice>
      ) : (
        <div className="space-y-3">
          {publications.items.map(entry => (
            <PublicationEntryBlock key={entry.publication.id} entry={entry} />
          ))}
        </div>
      )}
      <Pagination
        label="Publications"
        hasCursor={query.publicationsCursor !== undefined || publications.cursorStale}
        cursorStale={publications.cursorStale}
        firstHref={publicationsCursorHref(query, null, basePath)}
        nextHref={
          publications.nextCursor !== null
            ? publicationsCursorHref(query, publications.nextCursor, basePath)
            : null
        }
      />
    </div>
  );
}

function HandoffRevisionFields({ revision }: { revision: KFactoryHandoffRevision }) {
  return (
    <Fields>
      <Field label="Revision ID">
        <CodeText>{revision.id}</CodeText>
      </Field>
      <Field label="Version">{revision.version}</Field>
      <Field label="Kind">
        <CodeText>{revision.kind}</CodeText>
      </Field>
      <Field label="Attempt">
        {revision.attemptId ? (
          <CodeText>{revision.attemptId}</CodeText>
        ) : (
          <span className="text-muted-foreground">none</span>
        )}
      </Field>
      <Field label="Created by">
        <CodeText>{revision.createdBy}</CodeText>
      </Field>
      <Field label="Created">
        <ViewerTimestamp value={revision.createdAt} />
      </Field>
      <Field label="Output publication IDs">
        <IdList ids={revision.outputPublicationIds} />
      </Field>
      <Field label="Implementation refs">
        {revision.implementationRefs.length === 0 ? (
          <span className="text-muted-foreground">none</span>
        ) : (
          <ul className="space-y-1">
            {revision.implementationRefs.map((ref, index) => (
              <li key={`${ref.kind}-${index}`} className="text-xs break-all">
                <CodeText>{ref.kind}</CodeText>: <CodeText>{ref.value}</CodeText>
              </li>
            ))}
          </ul>
        )}
      </Field>
    </Fields>
  );
}

function HandoffSelectionBlock({
  handoffSelection,
  query,
  basePath = '/kfactory',
}: {
  handoffSelection: KFactoryViewerHandoffSelection;
  query: KFactoryViewerQuery;
  basePath?: string;
}) {
  if (handoffSelection.kind === 'stale') {
    return (
      <Notice tone="stale">
        The selected handoff is not available.{' '}
        <ViewerLink href={clearHandoffHref(query, basePath)}>Clear handoff selection</ViewerLink>
      </Notice>
    );
  }
  if (handoffSelection.kind !== 'ready') return null;
  const { handoff, revision } = handoffSelection;
  const selectedRevisionId =
    revision.kind === 'current'
      ? handoff.currentRevision.id
      : revision.kind === 'revision'
        ? revision.revision.id
        : null;

  return (
    <div className="min-w-0 space-y-3 rounded-md border border-border p-3">
      <h4 className="type-label text-foreground">Handoff detail</h4>
      <Fields>
        <Field label="Handoff ID">
          <CodeText>{handoff.id}</CodeText>
        </Field>
        <Field label="Producer unit">
          <CodeText>{handoff.producerUnitId}</CodeText>
        </Field>
        <Field label="Version">{handoff.version}</Field>
        <Field label="Created">
          <ViewerTimestamp value={handoff.createdAt} />
        </Field>
        <Field label="Updated">
          <ViewerTimestamp value={handoff.updatedAt} />
        </Field>
      </Fields>

      <div className="space-y-2">
        <h5 className="type-label text-foreground">Versions</h5>
        <DataTable
          caption="Handoff versions"
          headers={['Version', 'Revision ID', 'Kind', 'Attempt', 'Created', '']}
        >
          {handoff.revisions.map((entry: KFactoryHandoffRevisionSummary) => {
            const isCurrent = entry.id === handoff.currentRevision.id;
            return (
              <DataRow key={entry.id}>
                <DataCell>{entry.version}</DataCell>
                <DataCell>
                  <CodeText>{entry.id}</CodeText>
                </DataCell>
                <DataCell>{entry.kind}</DataCell>
                <DataCell>
                  {entry.attemptId ? <CodeText>{entry.attemptId}</CodeText> : '—'}
                </DataCell>
                <DataCell className="whitespace-nowrap">
                  <ViewerTimestamp value={entry.createdAt} />
                </DataCell>
                <DataCell>
                  <div className="flex flex-wrap items-center gap-2">
                    {isCurrent ? <Pill variant="new">Current</Pill> : null}
                    {entry.id === selectedRevisionId ? (
                      <Pill variant="secondary">Selected</Pill>
                    ) : null}
                    <ViewerLink
                      href={handoffHref(query, handoff.id, entry.id, basePath)}
                      ariaLabel={`Inspect handoff version ${entry.version}`}
                    >
                      Inspect version
                    </ViewerLink>
                  </div>
                </DataCell>
              </DataRow>
            );
          })}
        </DataTable>
      </div>

      {revision.kind === 'stale' ? (
        <Notice tone="stale">
          The selected handoff version is not available.{' '}
          <ViewerLink href={clearHandoffRevisionHref(query, basePath)}>
            Show current handoff
          </ViewerLink>
        </Notice>
      ) : (
        <div className="space-y-3">
          <h5 className="type-label text-foreground">
            {revision.kind === 'current' ? 'Current version' : 'Selected prior version'}
          </h5>
          <HandoffRevisionFields revision={revision.revision} />
          <div className="space-y-1">
            <h6 className="type-label text-foreground">Summary</h6>
            <InertPre text={revision.revision.summary} label="Handoff summary" />
          </div>
          <div className="space-y-1">
            <h6 className="type-label text-foreground">Notes</h6>
            <InertPre text={revision.revision.notes} label="Handoff notes" />
          </div>
          <div className="space-y-2">
            <h6 className="type-label text-foreground">Outputs</h6>
            {revision.revision.outputs.length === 0 ? (
              <p className="type-body text-muted-foreground">No output publications.</p>
            ) : (
              <DataTable
                caption="Handoff output publications"
                headers={['Publication', 'Version', 'Document', 'Document revision', 'Acceptance']}
              >
                {revision.revision.outputs.map((output: KFactoryArtifactPublicationSummary) => (
                  <DataRow key={output.id}>
                    <DataCell>
                      <CodeText>{output.id}</CodeText>
                    </DataCell>
                    <DataCell>{output.version}</DataCell>
                    <DataCell>
                      <span className="break-words">{output.documentName}</span>{' '}
                      <CodeText>{output.documentId}</CodeText>
                    </DataCell>
                    <DataCell>
                      <CodeText>{output.revision.id}</CodeText> v{output.revision.version}
                    </DataCell>
                    <DataCell>{output.acceptance.status}</DataCell>
                  </DataRow>
                ))}
              </DataTable>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function messageActorLabel(actor: KFactoryMessageSummary['actor']): ReactNode {
  return actor.kind === 'factory' ? 'factory' : <CodeText>{actor.userId}</CodeText>;
}

function MessageSummaryLine({
  message,
  query,
  basePath = '/kfactory',
}: {
  message: KFactoryMessageSummary;
  query: KFactoryViewerQuery;
  basePath?: string;
}) {
  return (
    <li className="min-w-0 text-xs break-words">
      <ViewerLink
        href={messageHref(query, message.id, basePath)}
        ariaLabel={`Open related message ${message.id}`}
      >
        {message.kind}
      </ViewerLink>{' '}
      · {messageActorLabel(message.actor)} · <ViewerTimestamp value={message.createdAt} /> ·{' '}
      <CodeText>{message.id}</CodeText>
    </li>
  );
}

function MessageSelectionBlock({
  messageSelection,
  messages,
  query,
  basePath = '/kfactory',
}: {
  messageSelection: KFactoryViewerMessageSelection;
  messages: KFactoryMessageSummary[];
  query: KFactoryViewerQuery;
  basePath?: string;
}) {
  if (messageSelection.kind === 'stale') {
    return (
      <Notice tone="stale">
        The selected message is not available.{' '}
        <ViewerLink href={clearMessageHref(query, basePath)}>Clear message selection</ViewerLink>
      </Notice>
    );
  }
  if (messageSelection.kind !== 'ready') return null;
  const { message } = messageSelection;
  const parentMessage = message.replyToMessageId
    ? messages.find(candidate => candidate.id === message.replyToMessageId)
    : undefined;
  const threadMessages = messages.filter(
    candidate => candidate.id !== message.id && candidate.threadId === message.threadId
  );
  return (
    <div className="min-w-0 space-y-3 rounded-md border border-border p-3">
      <h4 className="type-label text-foreground">Message detail</h4>
      <Fields>
        <Field label="Message ID">
          <CodeText>{message.id}</CodeText>
        </Field>
        <Field label="Kind">{message.kind}</Field>
        <Field label="Actor">
          {message.actor.kind === 'factory' ? (
            'factory'
          ) : (
            <CodeText>{message.actor.userId}</CodeText>
          )}
        </Field>
        <Field label="Source unit">
          {message.sourceUnitId ? <CodeText>{message.sourceUnitId}</CodeText> : '—'}
        </Field>
        <Field label="Target unit">
          {message.targetUnitId ? <CodeText>{message.targetUnitId}</CodeText> : '—'}
        </Field>
        <Field label="Reply to">
          {message.replyToMessageId ? (
            parentMessage ? (
              <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <ViewerLink
                  href={messageHref(query, parentMessage.id, basePath)}
                  ariaLabel={`Open parent message ${parentMessage.id}`}
                >
                  Parent message
                </ViewerLink>
                <span className="text-xs text-muted-foreground">
                  {parentMessage.kind} · {messageActorLabel(parentMessage.actor)} ·{' '}
                  <ViewerTimestamp value={parentMessage.createdAt} />
                </span>
                <CodeText>{parentMessage.id}</CodeText>
              </span>
            ) : (
              <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <ViewerLink
                  href={messageHref(query, message.replyToMessageId, basePath)}
                  ariaLabel={`Open parent message ${message.replyToMessageId}`}
                >
                  Parent message
                </ViewerLink>
                <span className="text-xs text-muted-foreground">(not on this page)</span>
                <CodeText>{message.replyToMessageId}</CodeText>
              </span>
            )
          ) : (
            '—'
          )}
        </Field>
        <Field label="Thread">
          <CodeText>{message.threadId}</CodeText>
          {threadMessages.length > 0 ? (
            <ul className="mt-1 space-y-1">
              {threadMessages.map(candidate => (
                <MessageSummaryLine
                  key={candidate.id}
                  message={candidate}
                  query={query}
                  basePath={basePath}
                />
              ))}
            </ul>
          ) : (
            <span className="ml-2 text-xs text-muted-foreground">
              No other messages on this page
            </span>
          )}
        </Field>
        <Field label="Document">
          {message.documentId ? <CodeText>{message.documentId}</CodeText> : '—'}
          {message.documentRevisionId ? (
            <>
              {' '}
              revision <CodeText>{message.documentRevisionId}</CodeText>
            </>
          ) : null}
        </Field>
        <Field label="Version">{message.version}</Field>
        <Field label="Created">
          <ViewerTimestamp value={message.createdAt} />
        </Field>
      </Fields>
      <InertPre text={message.body} label="Message body" />
    </div>
  );
}

type SelectedTask = Extract<KFactoryViewerTaskSelection, { kind: 'ready' }>;

function TaskRecord({
  task,
  query,
  basePath = '/kfactory',
}: {
  task: SelectedTask;
  query: KFactoryViewerQuery;
  basePath?: string;
}) {
  const { promptRevision } = task;
  const snapshot = promptRevision.kind === 'stale' ? null : promptRevision.revision;
  const selectedPromptId =
    promptRevision.kind === 'current'
      ? task.task.currentRevisionId
      : promptRevision.kind === 'revision'
        ? promptRevision.revision.id
        : null;

  return (
    <div className="min-w-0 space-y-5">
      <SubSection id="task-detail" title="Task details">
        <Fields>
          <Field label="Task ID">
            <CodeText>{task.task.id}</CodeText>
          </Field>
          <Field label="Version">{task.task.version}</Field>
          <Field label="State">
            <CodeText>{task.task.state}</CodeText>
          </Field>
          <Field label="Current revision ID">
            <CodeText>{task.task.currentRevisionId}</CodeText>
          </Field>
          <Field label="Profile pin">
            <ViewerLink
              href={configurationHref(
                query,
                task.task.configurationId,
                task.task.configurationRevisionId,
                basePath
              )}
            >
              <CodeText>{task.task.configurationId}</CodeText> @{' '}
              <CodeText>{task.task.configurationRevisionId}</CodeText>
            </ViewerLink>
          </Field>
          <Field label="Machine version">
            {task.task.machineVersion} (task machine version {task.task.taskMachineVersion})
          </Field>
          {task.transitions && (
            <Field label="Consumer change policy">
              <CodeText>{task.transitions.consumerChangePolicy}</CodeText>
            </Field>
          )}
          <Field label="Created">
            <ViewerTimestamp value={task.task.createdAt} />
          </Field>
          <Field label="Updated">
            <ViewerTimestamp value={task.task.updatedAt} />
          </Field>
        </Fields>
      </SubSection>

      <SubSection title="Prompt versions">
        <DataTable
          caption="Task prompt versions"
          headers={['Version', 'Revision ID', 'Profile pin', 'Machine version', 'Created', '']}
        >
          {task.task.revisions.map(entry => {
            const isCurrent = entry.id === task.task.currentRevisionId;
            return (
              <DataRow key={entry.id}>
                <DataCell>{entry.version}</DataCell>
                <DataCell>
                  <CodeText>{entry.id}</CodeText>
                </DataCell>
                <DataCell>
                  <CodeText>{entry.configurationRevisionId}</CodeText>
                </DataCell>
                <DataCell>{entry.machineVersion}</DataCell>
                <DataCell className="whitespace-nowrap">
                  <ViewerTimestamp value={entry.createdAt} />
                </DataCell>
                <DataCell>
                  <div className="flex flex-wrap items-center gap-2">
                    {isCurrent ? <Pill variant="new">Current</Pill> : null}
                    {entry.id === selectedPromptId ? (
                      <Pill variant="secondary">Selected</Pill>
                    ) : null}
                    <ViewerLink
                      href={promptRevisionHref(query, entry.id, basePath)}
                      ariaLabel={`Inspect prompt version ${entry.version}`}
                    >
                      Inspect version
                    </ViewerLink>
                  </div>
                </DataCell>
              </DataRow>
            );
          })}
        </DataTable>

        {promptRevision.kind !== 'stale' && (
          <div className="space-y-3">
            <h4 className="type-label text-foreground">
              {promptRevision.kind === 'current'
                ? 'Current prompt version'
                : 'Selected prior prompt version'}
            </h4>
            <Fields>
              <Field label="Revision ID">
                <CodeText>{promptRevision.revision.id}</CodeText>
              </Field>
              <Field label="Version">{promptRevision.revision.version}</Field>
              <Field label="State">
                <CodeText>{promptRevision.revision.state}</CodeText>
              </Field>
              <Field label="Created">
                <ViewerTimestamp value={promptRevision.revision.createdAt} />
              </Field>
              <Field label="Machine version">
                {promptRevision.revision.machineVersion} (task machine version{' '}
                {promptRevision.revision.taskMachineVersion})
              </Field>
            </Fields>
            <div className="space-y-1">
              <h5 className="type-label text-foreground">Prompt</h5>
              <InertPre text={promptRevision.revision.prompt} label="Task prompt" />
            </div>
          </div>
        )}
      </SubSection>

      {snapshot && promptRevision.kind === 'revision' ? (
        <SubSection title="Historical snapshot">
          <div className="space-y-4">
            <div className="space-y-2">
              <h4 className="type-label text-foreground">Snapshot graph</h4>
              <GraphBlock graph={snapshot.graph} />
            </div>
            <SnapshotUnits milestones={snapshot.milestones} units={snapshot.units} />
          </div>
        </SubSection>
      ) : null}
    </div>
  );
}

function pageCountMeta(list: { items: readonly unknown[]; nextCursor: string | null }): string {
  if (list.items.length === 0) return 'none';
  return `${list.items.length}${list.nextCursor !== null ? '+' : ''}`;
}

function messagesMeta(
  list: { items: readonly unknown[]; nextCursor: string | null },
  view: 'all' | 'open-questions'
): string {
  const count = pageCountMeta(list);
  return view === 'open-questions' ? `${count} · open questions` : count;
}

function TaskActivity({
  task,
  query,
  basePath = '/kfactory',
}: {
  task: KFactoryActivity;
  query: KFactoryViewerQuery;
  basePath?: string;
}) {
  return (
    <div className="divide-y border-y">
      <Disclosure
        title="Publications and consumer drift"
        meta={pageCountMeta(task.publications)}
        open={!!query.publicationsCursor}
      >
        <SubSection title="Publications and consumer drift">
          <PublicationsBlock publications={task.publications} query={query} basePath={basePath} />
        </SubSection>
      </Disclosure>

      <Disclosure
        title="Handoffs"
        meta={pageCountMeta(task.handoffs)}
        open={!!(query.handoff || query.handoffsCursor)}
      >
        <SubSection title="Handoffs">
          {task.handoffs.items.length === 0 ? (
            <Notice tone="empty">No handoffs saved for this plan.</Notice>
          ) : (
            <DataTable
              caption="Plan handoffs"
              headers={['Producer unit', 'Handoff', 'Version', 'Current revision', 'Updated', '']}
            >
              {task.handoffs.items.map((handoff: KFactoryHandoffSummary) => (
                <DataRow key={handoff.id}>
                  <DataCell>
                    <CodeText>{handoff.producerUnitId}</CodeText>
                  </DataCell>
                  <DataCell>
                    <CodeText>{handoff.id}</CodeText>
                  </DataCell>
                  <DataCell>{handoff.version}</DataCell>
                  <DataCell>
                    <CodeText>{handoff.currentRevision.id}</CodeText> v
                    {handoff.currentRevision.version}
                  </DataCell>
                  <DataCell className="whitespace-nowrap">
                    <ViewerTimestamp value={handoff.updatedAt} />
                  </DataCell>
                  <DataCell>
                    <div className="flex flex-wrap items-center gap-2">
                      {task.handoff.kind === 'ready' && task.handoff.handoff.id === handoff.id ? (
                        <Pill variant="secondary">Selected</Pill>
                      ) : null}
                      <ViewerLink
                        href={handoffHref(query, handoff.id, undefined, basePath)}
                        ariaLabel={`Inspect handoff ${handoff.id}`}
                      >
                        Inspect handoff
                      </ViewerLink>
                    </div>
                  </DataCell>
                </DataRow>
              ))}
            </DataTable>
          )}
          <Pagination
            label="Handoffs"
            hasCursor={query.handoffsCursor !== undefined || task.handoffs.cursorStale}
            cursorStale={task.handoffs.cursorStale}
            firstHref={handoffsCursorHref(query, null, basePath)}
            nextHref={
              task.handoffs.nextCursor !== null
                ? handoffsCursorHref(query, task.handoffs.nextCursor, basePath)
                : null
            }
          />
          <HandoffSelectionBlock
            handoffSelection={task.handoff}
            query={query}
            basePath={basePath}
          />
        </SubSection>
      </Disclosure>

      <Disclosure
        title="Messages"
        meta={messagesMeta(task.messages, task.messagesView)}
        open={!!(query.message || query.messagesView || query.messagesCursor)}
      >
        <SubSection
          title="Messages"
          actions={
            <div className="flex flex-wrap items-center gap-2">
              {task.messagesView === KFACTORY_VIEWER_MESSAGES_VIEWS.all ? (
                <Pill variant="secondary">All messages</Pill>
              ) : (
                <ViewerLink
                  href={messagesViewHref(query, KFACTORY_VIEWER_MESSAGES_VIEWS.all, basePath)}
                >
                  All messages
                </ViewerLink>
              )}
              {task.messagesView === KFACTORY_VIEWER_MESSAGES_VIEWS.openQuestions ? (
                <Pill variant="secondary">Open questions</Pill>
              ) : (
                <ViewerLink
                  href={messagesViewHref(
                    query,
                    KFACTORY_VIEWER_MESSAGES_VIEWS.openQuestions,
                    basePath
                  )}
                >
                  Open questions
                </ViewerLink>
              )}
            </div>
          }
        >
          {task.messages.items.length === 0 ? (
            <Notice tone="empty">
              {task.messagesView === KFACTORY_VIEWER_MESSAGES_VIEWS.openQuestions
                ? 'No open questions saved for this plan.'
                : 'No messages saved for this plan.'}
            </Notice>
          ) : (
            <DataTable
              caption="Plan messages"
              headers={[
                'Message',
                'Kind',
                'Actor',
                'Units',
                'Reply to',
                'Document',
                'Version',
                'Created',
                '',
              ]}
            >
              {task.messages.items.map((message: KFactoryMessageSummary) => (
                <DataRow key={message.id}>
                  <DataCell>
                    <CodeText>{message.id}</CodeText>
                  </DataCell>
                  <DataCell>{message.kind}</DataCell>
                  <DataCell>
                    {message.actor.kind === 'factory' ? (
                      'factory'
                    ) : (
                      <CodeText>{message.actor.userId}</CodeText>
                    )}
                  </DataCell>
                  <DataCell>
                    {message.sourceUnitId ? <CodeText>{message.sourceUnitId}</CodeText> : '—'} →{' '}
                    {message.targetUnitId ? <CodeText>{message.targetUnitId}</CodeText> : '—'}
                  </DataCell>
                  <DataCell>
                    {message.replyToMessageId ? (
                      <CodeText>{message.replyToMessageId}</CodeText>
                    ) : (
                      '—'
                    )}
                  </DataCell>
                  <DataCell>
                    {message.documentId ? <CodeText>{message.documentId}</CodeText> : '—'}
                  </DataCell>
                  <DataCell>{message.version}</DataCell>
                  <DataCell className="whitespace-nowrap">
                    <ViewerTimestamp value={message.createdAt} />
                  </DataCell>
                  <DataCell>
                    <div className="flex flex-wrap items-center gap-2">
                      {task.message.kind === 'ready' && task.message.message.id === message.id ? (
                        <Pill variant="secondary">Selected</Pill>
                      ) : null}
                      <ViewerLink
                        href={messageHref(query, message.id, basePath)}
                        ariaLabel={`Inspect message ${message.id}`}
                      >
                        Inspect message
                      </ViewerLink>
                    </div>
                  </DataCell>
                </DataRow>
              ))}
            </DataTable>
          )}
          <Pagination
            label="Messages"
            hasCursor={query.messagesCursor !== undefined || task.messages.cursorStale}
            cursorStale={task.messages.cursorStale}
            firstHref={messagesCursorHref(query, null, basePath)}
            nextHref={
              task.messages.nextCursor !== null
                ? messagesCursorHref(query, task.messages.nextCursor, basePath)
                : null
            }
          />
          <MessageSelectionBlock
            messageSelection={task.message}
            messages={task.messages.items}
            query={query}
            basePath={basePath}
          />
        </SubSection>
      </Disclosure>

      <Disclosure title="Journal" meta={pageCountMeta(task.journal)} open={!!query.journalCursor}>
        <SubSection title="Journal">
          <JournalBlock
            entries={task.journal.items}
            cursorStale={task.journal.cursorStale}
            hasCursor={query.journalCursor !== undefined || task.journal.cursorStale}
            firstHref={journalCursorHref(query, null, basePath)}
            nextHref={
              task.journal.nextCursor !== null
                ? journalCursorHref(query, task.journal.nextCursor, basePath)
                : null
            }
            emptyLabel="No journal entries yet."
          />
        </SubSection>
      </Disclosure>
    </div>
  );
}

function Disclosure({
  title,
  meta,
  open,
  children,
}: {
  title: string;
  meta?: ReactNode;
  open?: boolean;
  children: ReactNode;
}) {
  return (
    <details open={open} className="group/section min-w-0">
      <summary className="flex cursor-pointer flex-wrap items-center gap-x-2 gap-y-1 py-3 text-sm font-medium hover:text-link">
        <ChevronRight
          size={15}
          aria-hidden
          className="shrink-0 text-muted-foreground transition-transform group-open/section:rotate-90"
        />
        <span>{title}</span>
        {meta ? <span className="type-label font-normal text-muted-foreground">{meta}</span> : null}
      </summary>
      <div className="min-w-0 space-y-3 pb-4">{children}</div>
    </details>
  );
}

function UnitList({
  units,
  graph,
  selected,
  href,
}: {
  units: KFactoryTaskUnit[];
  graph: KFactoryTaskGraph;
  selected?: string;
  href: (id: string) => string;
}) {
  return (
    <ul aria-label="Work units" className="divide-y overflow-clip rounded-lg border">
      {units.map(unit => {
        const waitingReasons = graphWaitingReasons(graph, unit.id);
        const waiting = waitingReasons.length > 0;
        const complete = unit.state === 'done';
        const Icon = complete
          ? CheckCircle2
          : waiting
            ? CircleSlash
            : unit.state === 'in-progress'
              ? CircleDashed
              : Circle;
        return (
          <li key={unit.id}>
            <Link
              prefetch={false}
              href={href(unit.id)}
              aria-current={unit.id === selected || undefined}
              className="group flex min-h-12 items-start gap-3 px-3 py-3 hover:bg-surface-raised focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring aria-[current]:bg-surface-selected sm:items-center sm:px-4"
            >
              <Icon
                size={17}
                aria-hidden
                className={cn(
                  'mt-0.5 shrink-0 sm:mt-0',
                  complete || !waiting ? 'text-kfactory-success-icon' : 'text-kfactory-warning-icon'
                )}
              />
              <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1 text-sm">
                <span className="min-w-0 basis-full wrap-anywhere group-hover:text-link sm:flex-1">
                  <span className="mr-2 font-mono text-xs text-muted-foreground">{unit.id}</span>
                  {unit.description
                    .trim()
                    .split(/[\r\n]/, 1)[0]
                    .slice(0, 150)}
                </span>
                {unit.milestoneId && (
                  <span className="max-w-32 truncate text-xs text-muted-foreground">
                    {unit.milestoneId}
                  </span>
                )}
                {!!unit.conditions.length && (
                  <span
                    className="inline-flex items-center gap-1 text-xs text-muted-foreground"
                    title="Dependencies"
                  >
                    <GitFork size={13} aria-hidden />
                    {graph.prerequisites[unit.id]?.length ?? 0}
                  </span>
                )}
                {waiting && (
                  <span
                    className="text-xs text-kfactory-warning"
                    title={waitingReasons
                      .map(
                        reason =>
                          `Waiting for ${reason.workItemId} to reach ${reason.expectedState} (currently ${reason.currentState ?? 'unknown'})`
                      )
                      .join('; ')}
                  >
                    Waiting on {waitingReasons.map(reason => reason.workItemId).join(', ')}
                  </span>
                )}
                <span className="max-w-full rounded-full border px-2 py-0.5 text-xs wrap-anywhere">
                  {unit.state}
                </span>
              </span>
            </Link>
          </li>
        );
      })}
    </ul>
  );
}

function UnitProgressSummary({ units }: { units: KFactoryTaskUnit[] }) {
  const total = units.length;
  const done = units.filter(unit => unit.state === 'done').length;
  const running = units.filter(unit => unit.state === 'in-progress').length;
  if (total > 0 && done === total) {
    return (
      <div className="text-kfactory-success text-xs whitespace-nowrap tabular-nums">
        all {total} {total === 1 ? 'task' : 'tasks'} completed
      </div>
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-x-1 gap-y-1 text-xs whitespace-nowrap tabular-nums">
      <span className="text-kfactory-warning">{running} running</span>
      <span className="text-muted-foreground">,</span>
      <span className="text-kfactory-success">{done} completed</span>
      <span className="text-muted-foreground">,</span>
      <span className="text-muted-foreground">{total} total</span>
    </div>
  );
}

function Execution({
  data,
  query,
  units,
  basePath = '/kfactory',
}: {
  data: SelectedTask;
  query: KFactoryViewerQuery;
  units: KFactoryTaskUnit[];
  basePath?: string;
}) {
  const snapshot =
    data.promptRevision.kind === 'revision' ? data.promptRevision.revision : data.task;
  const selected = units.find(unit => unit.id === query.unit);
  const target = data.transitions?.units.find(
    entry => entry.target.kind === 'unit' && entry.target.unitId === selected?.id
  );
  const selectedWaitingReasons = selected ? graphWaitingReasons(snapshot.graph, selected.id) : [];
  const href = (id: string) => {
    const milestone = units.some(unit => unit.id === id) ? query.milestone : undefined;
    return `${unitHref(query, id, milestone, basePath)}#unit-detail`;
  };
  return (
    <>
      {!query.view ? (
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
          <h3 className="text-sm font-semibold">Work units</h3>
          <UnitProgressSummary units={units} />
        </div>
      ) : null}
      {data.promptRevision.kind === 'revision' && (
        <Notice tone="empty">
          Viewing task version {snapshot.version}.{' '}
          <ViewerLink href={taskHref({}, data.task.id, undefined, basePath)}>
            Return to current task
          </ViewerLink>
        </Notice>
      )}
      {!units.length ? (
        <Notice tone="empty">
          No work units in this {query.milestone ? 'milestone' : 'task'}.
        </Notice>
      ) : query.view ? (
        <DependencyDiagram
          units={snapshot.units}
          visibleIds={units.map(unit => unit.id)}
          readyIds={snapshot.graph.ready}
          focusedId={selected?.id}
          unitHref={href}
        />
      ) : (
        <UnitList units={units} graph={snapshot.graph} selected={selected?.id} href={href} />
      )}
      {selected && (
        <section aria-label="Unit details" id="unit-detail" className="scroll-mt-16 space-y-4">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-sm font-semibold">Unit details</h3>
            <Link
              prefetch={false}
              href={buildKFactoryViewerHref(
                {
                  task: data.task.id,
                  milestone: query.milestone,
                  revision: query.revision,
                  tab: KFACTORY_VIEWER_TABS.execution,
                  view: query.view,
                },
                {},
                basePath
              )}
              className="rounded p-2 hover:bg-surface-raised"
              aria-label="Close unit details"
            >
              <X aria-hidden size={16} />
            </Link>
          </div>
          <UnitBlock unit={selected} />
          {selectedWaitingReasons.length ? (
            <div className="space-y-2">
              {selectedWaitingReasons.map(reason => (
                <div
                  key={`${reason.workItemId}:${reason.expectedState}`}
                  className="rounded-md border border-kfactory-warning-border bg-kfactory-warning-surface px-3 py-2 text-sm text-kfactory-warning"
                >
                  <p className="font-medium">
                    Waiting for{' '}
                    <ViewerLink href={href(reason.workItemId)}>{reason.workItemId}</ViewerLink> to
                    reach {reason.expectedState}
                  </p>
                  <p className="mt-1 text-xs">
                    Currently {reason.currentState ?? 'unknown'} · condition {reason.condition} ·{' '}
                    {formatReasonCode(reason.reason)}
                  </p>
                </div>
              ))}
            </div>
          ) : null}
          {data.promptRevision.kind === 'current' && (
            <>
              <FileBrowser
                documents={data.documents}
                selection={data.document}
                query={query}
                basePath={basePath}
              />
              {target && (
                <Disclosure
                  title="Transition readiness and evidence"
                  meta={target.graphReady ? 'graph ready' : 'waiting reasons'}
                >
                  <TargetReadBlock read={target} label="Unit" />
                </Disclosure>
              )}
            </>
          )}
        </section>
      )}
      {!query.milestone &&
        !selected &&
        data.transitions &&
        data.promptRevision.kind === 'current' && (
          <Disclosure
            title="Task readiness and evidence"
            meta={data.transitions.task.graphReady ? 'graph ready' : 'waiting reasons'}
          >
            <TargetReadBlock read={data.transitions.task} label="Task" />
            <Fields>
              <Field label="Ready units">
                <IdList ids={data.transitions.readyUnits} />
              </Field>
            </Fields>
            <GraphBlock graph={snapshot.graph} unitHref={href} />
          </Disclosure>
        )}
      {data.activity && <TaskActivity task={data.activity} query={query} basePath={basePath} />}
    </>
  );
}

export function TaskSection({
  task: data,
  query,
  basePath = '/kfactory',
}: {
  task: SelectedTask;
  query: KFactoryViewerQuery;
  basePath?: string;
}) {
  const { task } = data;
  const snapshot = data.promptRevision.kind === 'revision' ? data.promptRevision.revision : task;
  const milestone = snapshot.milestones.find(m => m.id === query.milestone);
  const units = snapshot.units.filter(unit => !milestone || unit.milestoneId === milestone.id);
  const scope = { task: task.id, milestone: milestone?.id };
  const progress = {
    total: units.length,
    done: units.filter(unit => unit.state === 'done').length,
    inProgress: units.filter(unit => unit.state === 'in-progress').length,
  };
  const taskTitle = snapshot.prompt.trim().split(/[\r\n]/, 1)[0];
  const milestoneTitle = milestone
    ? (milestone.plan ?? '')
        .replace(/\r\n/g, '\n')
        .split('\n')
        .map(line => line.trim())
        .find(Boolean) ||
      (milestone.exitCriteria ?? '')
        .replace(/\r\n/g, '\n')
        .split('\n')
        .map(line => line.trim())
        .find(Boolean) ||
      'Untitled milestone'
    : '';
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-4 overflow-hidden p-4 md:p-6">
      <header className="min-w-0 shrink-0">
        {milestone ? (
          <div className="flex min-w-0 items-start gap-2.5">
            <span className="inline-flex h-7 shrink-0 items-center rounded-md border border-border bg-surface-raised px-2 font-mono text-sm font-semibold tracking-wide text-muted-foreground">
              {milestone.id}
            </span>
            <TaskProgressBadge progress={progress} className="mt-1" />
            <h2
              className="line-clamp-2 min-w-0 text-xl font-semibold wrap-anywhere"
              title={milestoneTitle}
            >
              {milestoneTitle}
            </h2>
          </div>
        ) : (
          <div className="min-w-0 space-y-1.5">
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <span className="rounded border px-1.5 py-0.5 wrap-anywhere">{snapshot.state}</span>
            </div>
            <h2 className="line-clamp-2 text-xl font-semibold wrap-anywhere" title={taskTitle}>
              {taskTitle.slice(0, 110) || 'Untitled task'}
            </h2>
          </div>
        )}
      </header>
      {data.promptRevision.kind === 'stale' && (
        <Notice tone="stale">
          The selected prompt version is not available.{' '}
          <ViewerLink href={currentPromptHref(query, basePath)}>Show current prompt</ViewerLink>
        </Notice>
      )}
      <ViewerTabs
        active={
          query.tab === KFACTORY_VIEWER_TABS.execution
            ? query.view
              ? 'diagram'
              : 'tasks'
            : 'documents'
        }
        documentsHref={buildKFactoryViewerHref(scope, {}, basePath)}
        tasksHref={buildKFactoryViewerHref(
          { ...scope, tab: KFACTORY_VIEWER_TABS.execution },
          {},
          basePath
        )}
        diagramHref={buildKFactoryViewerHref(
          { ...scope, tab: KFACTORY_VIEWER_TABS.execution, view: 'diagram' },
          {},
          basePath
        )}
        tasksProgress={progress}
      >
        {query.tab === KFACTORY_VIEWER_TABS.execution ? (
          <Execution data={data} units={units} query={query} basePath={basePath} />
        ) : (
          <FileBrowser
            documents={data.documents}
            selection={data.document}
            query={query}
            basePath={basePath}
          />
        )}
        {milestone ? (
          <Disclosure title="Milestone plan and exit criteria" meta="milestone">
            {milestone.plan && <InertPre label="Milestone plan" text={milestone.plan} />}
            {milestone.exitCriteria && (
              <InertPre label="Exit criteria" text={milestone.exitCriteria} />
            )}
            {!milestone.plan && !milestone.exitCriteria && (
              <Notice tone="empty">No plan or exit criteria yet.</Notice>
            )}
          </Disclosure>
        ) : (
          <Disclosure
            title="Task details and prompt history"
            meta={`${task.revisions.length} prompt ${task.revisions.length === 1 ? 'version' : 'versions'}`}
            open={!!query.revision || data.promptRevision.kind === 'stale'}
          >
            <TaskRecord task={data} query={query} basePath={basePath} />
          </Disclosure>
        )}
      </ViewerTabs>
    </div>
  );
}
