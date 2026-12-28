import { ChevronRight, FileText, Folder, History } from 'lucide-react';
import type { KFactoryDocumentSummary } from '@/lib/kfactory/documents';
import type { KFactoryViewerDocumentSelection } from './viewer-data';
import { documentHref, folderHref, type KFactoryViewerQuery } from './viewer-query';
import { CodeText, InertPre, Notice, ViewerLink } from './viewer-ui';

function FilePath({
  path,
  query,
  file,
  basePath,
}: {
  path: string;
  query: KFactoryViewerQuery;
  file?: string;
  basePath: string;
}) {
  const parts = path ? path.split('/') : [];
  return (
    <nav aria-label="Document path" className="flex flex-wrap items-center gap-1 text-sm">
      <ViewerLink href={folderHref(query, '', basePath)}>Files</ViewerLink>
      {parts.map((part, index) => (
        <span className="flex min-w-0 items-center gap-1 break-all" key={index}>
          <ChevronRight size={14} className="shrink-0 text-muted-foreground" aria-hidden />
          <ViewerLink href={folderHref(query, parts.slice(0, index + 1).join('/'), basePath)}>
            {part}
          </ViewerLink>
        </span>
      ))}
      {file ? (
        <>
          <ChevronRight size={14} aria-hidden />
          <span className="break-all font-medium">{file}</span>
        </>
      ) : null}
    </nav>
  );
}

function FilePreview({
  selection,
  query,
  basePath,
}: {
  selection: Extract<KFactoryViewerDocumentSelection, { kind: 'ready' }>;
  query: KFactoryViewerQuery;
  basePath: string;
}) {
  const { document, revision } = selection;
  const path = document.name.split('/');
  const file = path.pop();
  return (
    <div className="space-y-4">
      <FilePath path={path.join('/')} query={query} file={file} basePath={basePath} />
      <article aria-label="Document detail" className="overflow-clip rounded-lg border">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b bg-surface-inset px-4 py-3 text-xs text-muted-foreground">
          <FileText size={16} aria-hidden />
          {document.retiredAt && <span>Retired</span>}
          {revision.kind !== 'stale' && (
            <>
              <span className="text-foreground">v{revision.revision.version}</span>
              <span>{revision.revision.mediaType}</span>
              <span>{revision.revision.role}</span>
              <time dateTime={revision.revision.createdAt}>
                {revision.revision.createdAt.slice(0, 10)}
              </time>
            </>
          )}
          <details className="group ml-auto basis-auto open:basis-full">
            <summary className="cursor-pointer list-none rounded text-sm text-link hover:underline">
              <History size={14} aria-hidden className="mr-1 inline" />
              Version history
            </summary>
            <div className="mt-3 break-all">
              Document ID: <CodeText>{document.id}</CodeText>
            </div>
            <ul className="mt-2 divide-y">
              {document.revisions.toReversed().map(entry => (
                <li key={entry.id} className="flex flex-wrap items-center gap-2 py-2">
                  <ViewerLink
                    href={documentHref(query, document.id, entry.id, basePath)}
                    ariaLabel={`Inspect document version ${entry.version}`}
                  >
                    v{entry.version}
                  </ViewerLink>
                  <CodeText>{entry.id}</CodeText>
                  {entry.id === document.currentRevision.id && 'Current'}
                  {revision.kind !== 'stale' && entry.id === revision.revision.id && ' Selected'}
                  <span className="break-all">{entry.createdBy}</span>
                  <time dateTime={entry.createdAt}>{entry.createdAt.slice(0, 10)}</time>
                </li>
              ))}
            </ul>
          </details>
        </div>
        {revision.kind === 'stale' ? (
          <Notice>
            The selected document version is not available.{' '}
            <ViewerLink href={documentHref(query, document.id, undefined, basePath)}>
              Show current version
            </ViewerLink>
          </Notice>
        ) : (
          <div className="space-y-3 p-4">
            <div className="break-all text-xs text-muted-foreground">
              Revision <CodeText>{revision.revision.id}</CodeText>
            </div>
            <InertPre label="Document content" text={revision.revision.content} />
          </div>
        )}
      </article>
    </div>
  );
}

export function FileBrowser({
  documents,
  selection,
  query,
  basePath = '/kfactory',
}: {
  documents: KFactoryDocumentSummary[];
  selection: KFactoryViewerDocumentSelection;
  query: KFactoryViewerQuery;
  basePath?: string;
}) {
  if (selection.kind === 'ready') {
    return <FilePreview selection={selection} query={query} basePath={basePath} />;
  }
  const path = query.folder ?? '';
  const prefix = path ? `${path}/` : '';
  const folders = new Map<string, number>();
  const files = [];
  for (const document of documents) {
    if (!document.name.startsWith(prefix)) continue;
    const name = document.name.slice(prefix.length);
    const slash = name.indexOf('/');
    if (slash < 0) files.push({ name, document });
    else {
      const directory = name.slice(0, slash);
      folders.set(directory, (folders.get(directory) ?? 0) + 1);
    }
  }
  const row =
    'group flex min-h-11 items-center gap-3 px-4 py-2 text-sm transition-colors hover:bg-surface-raised focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring';
  const scope = query.unit ? 'unit' : query.milestone ? 'milestone' : 'task';
  return (
    <section aria-label={`${scope} files`} className="space-y-3">
      <FilePath path={path} query={query} basePath={basePath} />
      {selection.kind === 'stale' && (
        <Notice>The selected document is not available in this {scope}.</Notice>
      )}
      <div className="overflow-clip rounded-lg border">
        <div className="flex items-center justify-between gap-3 border-b bg-surface-inset px-4 py-2.5 text-xs font-medium text-muted-foreground">
          <span>Name</span>
          <span>Last updated</span>
        </div>
        <ul className="divide-y">
          {path && (
            <li>
              <a
                className={row}
                href={folderHref(query, path.split('/').slice(0, -1).join('/'), basePath)}
                aria-label="Parent folder"
              >
                <Folder size={16} aria-hidden />
                ..
              </a>
            </li>
          )}
          {Array.from(folders, ([directory, count]) => (
            <li key={directory}>
              <a
                className={row}
                href={folderHref(query, prefix + directory, basePath)}
                aria-label={`Open folder ${directory}`}
              >
                <Folder size={16} aria-hidden className="shrink-0 fill-current text-link" />
                <span className="min-w-0 flex-1 break-all font-medium group-hover:underline">
                  {directory}
                </span>
                <span className="text-xs text-muted-foreground">
                  {count} {count === 1 ? 'file' : 'files'}
                </span>
              </a>
            </li>
          ))}
          {files.map(({ name, document }) => (
            <li key={`file:${document.id}`}>
              <a
                className={row}
                href={documentHref(query, document.id, undefined, basePath)}
                aria-label={`Open file ${name}`}
              >
                <FileText size={16} aria-hidden className="shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1 break-all group-hover:text-link group-hover:underline">
                  {name}
                </span>
                {document.retiredAt && (
                  <span className="text-xs text-muted-foreground">Retired</span>
                )}
                <span className="text-xs text-muted-foreground">
                  v{document.currentRevision.version}
                </span>
                <time
                  dateTime={document.updatedAt}
                  className="shrink-0 text-xs text-muted-foreground"
                >
                  {document.updatedAt.slice(0, 10)}
                </time>
              </a>
            </li>
          ))}
        </ul>
        {!files.length && !folders.size && (
          <p className="px-4 py-10 text-center text-sm text-muted-foreground">
            {path ? 'This folder is no longer available.' : `No files for this ${scope} yet.`}
          </p>
        )}
      </div>
    </section>
  );
}
