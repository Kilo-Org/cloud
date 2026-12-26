import type { KFactoryViewerJournalEntry } from './viewer-data';
import { CodeText, DataCell, DataRow, DataTable, Notice, Pagination } from './viewer-ui';

function actorLabel(entry: KFactoryViewerJournalEntry): string {
  return entry.actor.kind === 'factory' ? 'factory' : entry.actor.userId;
}

function journalDetailItems(entry: KFactoryViewerJournalEntry): Array<[string, string]> {
  const items: Array<[string, string]> = [];
  if (entry.planId) items.push(['plan', entry.planId]);
  if (entry.configurationId) items.push(['configuration', entry.configurationId]);
  if (entry.revisionId) items.push(['configurationRevision', entry.revisionId]);
  if (entry.taskId) items.push(['task', entry.taskId]);
  if (entry.taskRevisionId) items.push(['taskRevision', entry.taskRevisionId]);
  if (entry.documentId) items.push(['document', entry.documentId]);
  if (entry.documentRevisionId) items.push(['documentRevision', entry.documentRevisionId]);
  if (entry.unitId) items.push(['unit', entry.unitId]);
  if (entry.conditionId) items.push(['condition', entry.conditionId]);
  if (entry.transitionId) items.push(['transition', entry.transitionId]);
  if (entry.fromState !== undefined || entry.toState !== undefined) {
    items.push(['state', `${entry.fromState ?? '—'} → ${entry.toState ?? '—'}`]);
  }
  if (entry.version !== undefined) items.push(['version', String(entry.version)]);
  if (entry.evidence !== undefined) items.push(['evidence', JSON.stringify(entry.evidence)]);
  return items;
}

export function JournalBlock({
  entries,
  cursorStale,
  hasCursor,
  firstHref,
  nextHref,
  emptyLabel,
}: {
  entries: KFactoryViewerJournalEntry[];
  cursorStale: boolean;
  hasCursor: boolean;
  firstHref: string;
  nextHref: string | null;
  emptyLabel: string;
}) {
  return (
    <div className="min-w-0 space-y-3">
      {entries.length === 0 ? (
        <Notice tone="empty">{emptyLabel}</Notice>
      ) : (
        <DataTable
          caption="Journal entries"
          headers={['Time', 'Actor', 'Action', 'Target', 'Outcome', 'Details']}
        >
          {entries.map(entry => (
            <DataRow key={entry.id}>
              <DataCell className="whitespace-nowrap">
                <time dateTime={entry.timestamp}>
                  <CodeText>{entry.timestamp}</CodeText>
                </time>
              </DataCell>
              <DataCell className="break-all">
                <CodeText>{actorLabel(entry)}</CodeText>
              </DataCell>
              <DataCell>
                <CodeText>{entry.action}</CodeText>
              </DataCell>
              <DataCell className="break-all">
                <CodeText>{entry.target}</CodeText>
              </DataCell>
              <DataCell>
                <CodeText>{entry.outcome}</CodeText>
              </DataCell>
              <DataCell>
                <ul className="space-y-1">
                  {journalDetailItems(entry).map(([key, value]) => (
                    <li key={key} className="text-xs break-all">
                      <span className="type-label text-muted-foreground">{key}: </span>
                      <CodeText>{value}</CodeText>
                    </li>
                  ))}
                </ul>
              </DataCell>
            </DataRow>
          ))}
        </DataTable>
      )}
      <Pagination
        label="Journal"
        hasCursor={hasCursor}
        cursorStale={cursorStale}
        firstHref={firstHref}
        nextHref={nextHref}
      />
    </div>
  );
}
