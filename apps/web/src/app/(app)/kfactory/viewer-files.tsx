import { FileText, Folder } from 'lucide-react';
import Link from 'next/link';
import type { KFactoryDocumentSummary } from '@/lib/kfactory/documents';
import type { KFactoryViewerDocumentSelection } from './viewer-data';
import { DocumentMenu } from './viewer-document-menu';
import { ViewerMarkdown } from './viewer-markdown';
import { documentHref, folderHref, type KFactoryViewerQuery } from './viewer-query';
import { Notice, ViewerLink, ViewerTimestamp } from './viewer-ui';

const firstCrumbShape =
  'polygon(0 0, calc(100% - 8px) 0, 100% 50%, calc(100% - 8px) 100%, 0 100%)';
const nextCrumbShape =
  'polygon(0 0, calc(100% - 8px) 0, 100% 50%, calc(100% - 8px) 100%, 0 100%, 8px 50%)';
const crumbSegment =
  'inline-flex h-7 shrink-0 items-center justify-center px-3 text-xs font-medium whitespace-nowrap transition-colors';
const crumbLink = `${crumbSegment} bg-surface-raised text-muted-foreground hover:bg-surface-hover hover:text-foreground`;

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
    <nav
      aria-label="Document path"
      className="flex max-w-full items-center overflow-x-auto py-0.5 text-sm"
    >
      <div className="flex shrink-0 items-center">
        <Link
          prefetch={false}
          href={folderHref(query, '', basePath)}
          className={crumbLink}
          style={{ clipPath: firstCrumbShape }}
        >
          /
        </Link>
        {parts.map((part, index) => (
          <Link
            key={index}
            prefetch={false}
            href={folderHref(query, parts.slice(0, index + 1).join('/'), basePath)}
            className={`${crumbLink} -ml-[7px]`}
            style={{ clipPath: nextCrumbShape }}
          >
            {part}
          </Link>
        ))}
        {file ? (
          <span
            className={`${crumbSegment} bg-surface-selected -ml-[7px] font-semibold text-foreground`}
            style={{ clipPath: nextCrumbShape }}
          >
            {file}
          </span>
        ) : null}
      </div>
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
  const revisionEntries = document.revisions.toReversed().map(entry => ({
    id: entry.id,
    version: entry.version,
    href: documentHref(query, document.id, entry.id, basePath),
    createdAt: entry.createdAt,
    isCurrent: entry.id === document.currentRevision.id,
    isSelected: revision.kind !== 'stale' && entry.id === revision.revision.id,
  }));
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 flex-1">
          <FilePath path={path.join('/')} query={query} file={file} basePath={basePath} />
        </div>
        <div className="text-muted-foreground flex shrink-0 items-center gap-3 text-xs">
          {document.retiredAt ? <span>Retired</span> : null}
          {revision.kind !== 'stale' ? (
            <>
              <ViewerTimestamp value={revision.revision.createdAt} />
              <span>{revision.revision.mediaType}</span>
            </>
          ) : null}
          <DocumentMenu revisions={revisionEntries} />
        </div>
      </div>
      <article aria-label="Document detail" className="flex min-h-0 min-w-0 flex-1 flex-col gap-3">
        {revision.kind === 'stale' ? (
          <Notice>
            The selected document version is not available.{' '}
            <ViewerLink href={documentHref(query, document.id, undefined, basePath)}>
              Show current version
            </ViewerLink>
          </Notice>
        ) : revision.revision.mediaType === 'text/markdown' ? (
          <div aria-label="Document content" className="min-h-0 flex-1 overflow-auto">
            <ViewerMarkdown content={revision.revision.content} />
          </div>
        ) : (
          <pre
            aria-label="Document content"
            className="type-body min-h-0 flex-1 overflow-auto font-mono text-xs break-words whitespace-pre-wrap text-foreground"
          >
            {revision.revision.content}
          </pre>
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
    <section aria-label={`${scope} files`} className="flex min-h-0 min-w-0 flex-1 flex-col gap-3">
      <FilePath path={path} query={query} basePath={basePath} />
      {selection.kind === 'stale' && (
        <Notice>The selected document is not available in this {scope}.</Notice>
      )}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <ul className="min-h-0 flex-1 divide-y overflow-y-auto">
          {path && (
            <li>
              <Link
                prefetch={false}
                className={row}
                href={folderHref(query, path.split('/').slice(0, -1).join('/'), basePath)}
                aria-label="Parent folder"
              >
                <Folder size={16} aria-hidden />
                ..
              </Link>
            </li>
          )}
          {Array.from(folders, ([directory, count]) => (
            <li key={directory}>
              <Link
                prefetch={false}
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
              </Link>
            </li>
          ))}
          {files.map(({ name, document }) => (
            <li key={`file:${document.id}`}>
              <Link
                prefetch={false}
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
                <ViewerTimestamp value={document.updatedAt} className="shrink-0" />
              </Link>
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
