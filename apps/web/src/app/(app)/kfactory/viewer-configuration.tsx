import type { KFactoryTaskSummary } from '@/lib/kfactory/tasks';
import type { KFactoryViewerConfigurationSelection } from './viewer-data';
import { JournalBlock } from './viewer-journal';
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
  Pill,
  SubSection,
  ViewerLink,
  ViewerSection,
  ViewerTimestamp,
} from './viewer-ui';
import {
  clearConfigurationHref,
  configurationHref,
  configurationJournalCursorHref,
  type KFactoryViewerQuery,
} from './viewer-query';

function pinnedTaskCount(configurationId: string, tasks: KFactoryTaskSummary[]): number {
  return tasks.filter(task => task.configurationId === configurationId).length;
}

export function ConfigurationSection({
  tasks,
  configuration,
  query,
  basePath = '/kfactory',
}: {
  tasks: KFactoryTaskSummary[];
  configuration: KFactoryViewerConfigurationSelection;
  query: KFactoryViewerQuery;
  basePath?: string;
}) {
  return (
    <ViewerSection
      id="profiles"
      title="Profile"
      description="Immutable prompt versions, skills, workflow and the plans pinned to this profile."
    >
      {configuration.kind === 'none' ? (
        <Notice tone="empty">No KFactory profiles yet.</Notice>
      ) : null}

      {configuration.kind === 'stale' ? (
        <Notice tone="stale">
          The selected profile is not available. It may have been removed, or it may belong to
          another owner.{' '}
          <ViewerLink href={clearConfigurationHref(query, basePath)}>
            Clear profile selection
          </ViewerLink>
        </Notice>
      ) : null}

      {configuration.kind === 'ready' ? (
        <SubSection id="profile-detail" title="Profile detail">
          <Fields>
            <Field label="Profile ID">
              <CodeText>{configuration.configuration.id}</CodeText>
            </Field>
            <Field label="Current version">{configuration.configuration.version}</Field>
            <Field label="Current revision ID">
              <CodeText>{configuration.configuration.currentRevisionId}</CodeText>
            </Field>
            <Field label="Created">
              <ViewerTimestamp value={configuration.configuration.createdAt} />
            </Field>
            <Field label="Updated">
              <ViewerTimestamp value={configuration.configuration.updatedAt} />
            </Field>
            <Field label="Pinned by plans">
              {pinnedTaskCount(configuration.configuration.id, tasks)}
            </Field>
          </Fields>

          <SubSection title="Versions">
            <DataTable
              caption="Profile versions"
              headers={['Version', 'Revision ID', 'Created', '']}
            >
              {configuration.revisions.map(entry => {
                const selectedRevisionId =
                  configuration.revision.kind === 'current'
                    ? configuration.configuration.currentRevisionId
                    : configuration.revision.kind === 'revision'
                      ? configuration.revision.revision.id
                      : null;
                const isCurrent = entry.id === configuration.configuration.currentRevisionId;
                return (
                  <DataRow key={entry.id}>
                    <DataCell>{entry.version}</DataCell>
                    <DataCell>
                      <CodeText>{entry.id}</CodeText>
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
                          href={configurationHref(
                            query,
                            configuration.configuration.id,
                            entry.id,
                            basePath
                          )}
                          ariaLabel={`Inspect profile version ${entry.version}`}
                        >
                          Inspect version
                        </ViewerLink>
                      </div>
                    </DataCell>
                  </DataRow>
                );
              })}
            </DataTable>
          </SubSection>

          {configuration.revision.kind === 'stale' ? (
            <Notice tone="stale">
              The selected profile version is not available.{' '}
              <ViewerLink
                href={configurationHref(query, configuration.configuration.id, undefined, basePath)}
              >
                Show current version
              </ViewerLink>
            </Notice>
          ) : (
            <SubSection
              title={
                configuration.revision.kind === 'current'
                  ? 'Current version'
                  : 'Selected prior version'
              }
            >
              <Fields>
                <Field label="Revision ID">
                  <CodeText>{configuration.revision.revision.id}</CodeText>
                </Field>
                <Field label="Version">{configuration.revision.revision.version}</Field>
                <Field label="Created">
                  <ViewerTimestamp value={configuration.revision.revision.createdAt} />
                </Field>
              </Fields>
              <div className="space-y-1">
                <h4 className="type-label text-foreground">Prompt</h4>
                <InertPre text={configuration.revision.revision.prompt} label="Profile prompt" />
              </div>
              <div className="space-y-2">
                <h4 className="type-label text-foreground">Skills</h4>
                {configuration.revision.revision.skills.length === 0 ? (
                  <p className="type-body text-muted-foreground">No skills in this version.</p>
                ) : (
                  <ul className="space-y-3">
                    {configuration.revision.revision.skills.map((skill, index) => (
                      <li key={`${skill.name}-${index}`} className="min-w-0 space-y-1">
                        <CodeText>{skill.name}</CodeText>
                        <InertPre text={skill.text} label={`Skill ${index + 1} text`} />
                      </li>
                    ))}
                  </ul>
                )}
              </div>
              <div className="space-y-1">
                <h4 className="type-label text-foreground">Workflow</h4>
                <JsonPre
                  value={configuration.revision.revision.workflow}
                  label="Profile workflow"
                />
              </div>
            </SubSection>
          )}

          <SubSection title="Profile journal">
            <JournalBlock
              entries={configuration.journal.items}
              cursorStale={configuration.journal.cursorStale}
              hasCursor={
                query.configurationJournalCursor !== undefined || configuration.journal.cursorStale
              }
              firstHref={configurationJournalCursorHref(query, null, basePath)}
              nextHref={
                configuration.journal.nextCursor !== null
                  ? configurationJournalCursorHref(
                      query,
                      configuration.journal.nextCursor,
                      basePath
                    )
                  : null
              }
              emptyLabel="No profile journal entries yet."
            />
          </SubSection>
        </SubSection>
      ) : null}
    </ViewerSection>
  );
}
