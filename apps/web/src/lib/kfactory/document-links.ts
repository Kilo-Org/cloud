import type { KFactoryDocumentSummary } from './documents';

const documentNameSegmentPattern = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const markdownLinkTargetPattern = /!?\[[^\]\n]*\]\(\s*(<[^>\n]+>|[^)\s]+)/g;
const markdownImagePattern = /!\[[^\]\n]*\]\(\s*(<[^>\n]+>|[^)\s]+)/;
const markdownHeadingPattern = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
const referenceDefinitionPattern = /^\s*\[[^\]\n]+\]:\s*(<[^>\n]+>|\S+)/gm;
const schemePattern = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const taskBoardRepoPathPattern =
  /^https:\/\/github\.com\/Kilo-Org\/task-board\/(?:blob|tree)\/main\/org-permission-policy\/([^?#\s]+)/;
const taskBoardRepoUrlPattern =
  /https:\/\/github\.com\/Kilo-Org\/task-board\/(?:blob|tree)\/main\/org-permission-policy\/[^\s<>)]+/g;

export type KFactoryDocumentLinkScope = {
  scope: 'task' | 'milestone' | 'unit';
  milestoneId?: string | null;
  unitId?: string | null;
  name: string;
};

export type KFactoryDocumentLinkTarget = {
  documentId: string;
  revisionId: string;
  mediaType: string;
  milestoneId: string | null;
  unitId: string | null;
  fragment: string;
};

export type KFactoryDocumentLinkMap = Record<string, KFactoryDocumentLinkTarget>;

export type KFactoryResolvedDocumentTarget = {
  raw: string;
  fragment: string;
  scope: 'task' | 'milestone' | 'unit';
  milestoneId: string | null;
  unitId: string | null;
  name: string;
  taskScopeName?: string | null;
};

export type KFactoryMarkdownHeadingImageAnchor = {
  anchor: string;
  imageTarget: string;
};

export function slugifyMarkdownHeading(text: string) {
  return text
    .toLowerCase()
    .trim()
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s+/g, '-');
}

function plainHeadingText(raw: string) {
  return raw
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[`*_~]/g, '')
    .trim();
}

export function extractMarkdownHeadingImageAnchors(
  content: string
): KFactoryMarkdownHeadingImageAnchor[] {
  const anchors: KFactoryMarkdownHeadingImageAnchor[] = [];
  const slugCounts = new Map<string, number>();
  let currentAnchor: string | null = null;
  let currentHasImage = false;
  let inCodeFence = false;
  for (const line of content.split('\n')) {
    if (line.trim().startsWith('```')) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence) continue;
    const heading = line.match(markdownHeadingPattern);
    if (heading) {
      const base = slugifyMarkdownHeading(plainHeadingText(heading[2] ?? '')) || 'section';
      const count = slugCounts.get(base) ?? 0;
      slugCounts.set(base, count + 1);
      currentAnchor = `#${count === 0 ? base : `${base}-${count}`}`;
      currentHasImage = false;
      continue;
    }
    if (!currentAnchor || currentHasImage) continue;
    const image = line.match(markdownImagePattern);
    if (!image) continue;
    const raw = stripWrappedTarget(image[1] ?? '');
    if (!raw) continue;
    anchors.push({ anchor: currentAnchor, imageTarget: raw });
    currentHasImage = true;
  }
  return anchors;
}

function isRelativeMarkdownTarget(target: string) {
  const trimmed = target.trim();
  if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//')) return false;
  return !schemePattern.test(trimmed);
}

function taskBoardRepoPath(target: string) {
  const match = target.trim().match(taskBoardRepoPathPattern);
  return match?.[1] ?? null;
}

function stripWrappedTarget(target: string) {
  const trimmed = target.trim();
  return trimmed.startsWith('<') && trimmed.endsWith('>') ? trimmed.slice(1, -1) : trimmed;
}

export function extractRelativeMarkdownTargets(content: string) {
  const targets = new Set<string>();
  for (const pattern of [markdownLinkTargetPattern, referenceDefinitionPattern]) {
    pattern.lastIndex = 0;
    for (const match of content.matchAll(pattern)) {
      const raw = stripWrappedTarget(match[1] ?? '');
      if (taskBoardRepoPath(raw) || isRelativeMarkdownTarget(raw)) targets.add(raw);
    }
  }
  for (const match of content.matchAll(taskBoardRepoUrlPattern)) {
    if (match[0]) targets.add(match[0]);
  }
  return [...targets];
}

function sourceVirtualSegments(source: KFactoryDocumentLinkScope) {
  const nameSegments = source.name.split('/').filter(Boolean);
  if (source.scope === 'milestone' && source.milestoneId) {
    return [source.milestoneId.toLowerCase(), ...nameSegments];
  }
  return nameSegments;
}

function normalizeRelativePath(baseSegments: readonly string[], targetPath: string) {
  if (targetPath.startsWith('/') || targetPath.includes('\\')) return null;
  const segments = [...baseSegments];
  for (const segment of targetPath.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      if (segments.length === 0) return null;
      segments.pop();
      continue;
    }
    if (!documentNameSegmentPattern.test(segment)) return null;
    segments.push(segment);
  }
  return segments.length > 0 ? segments : null;
}

export function resolveKFactoryDocumentTargets(
  content: string,
  source: KFactoryDocumentLinkScope,
  milestones: readonly { id: string }[]
): KFactoryResolvedDocumentTarget[] {
  const milestoneSlugs = new Map(
    milestones.map(milestone => [milestone.id.toLowerCase(), milestone.id])
  );
  const baseSegments = sourceVirtualSegments(source).slice(0, -1);
  const resolved = new Map<string, KFactoryResolvedDocumentTarget>();
  for (const raw of extractRelativeMarkdownTargets(content)) {
    const repoPath = taskBoardRepoPath(raw);
    const hashIndex = raw.indexOf('#');
    const fragment = repoPath ? '' : hashIndex >= 0 ? raw.slice(hashIndex) : '';
    const beforeHash = hashIndex >= 0 ? raw.slice(0, hashIndex) : raw;
    const queryIndex = beforeHash.indexOf('?');
    const targetPath = repoPath ?? (queryIndex >= 0 ? beforeHash.slice(0, queryIndex) : beforeHash);
    if (!targetPath) continue;
    let decodedPath = targetPath;
    try {
      decodedPath = decodeURIComponent(targetPath);
    } catch {
      continue;
    }
    const segments = normalizeRelativePath(repoPath ? [] : baseSegments, decodedPath);
    if (!segments) continue;
    const milestoneId = milestoneSlugs.get(segments[0]!.toLowerCase());
    if (milestoneId && segments.length > 1) {
      resolved.set(raw, {
        raw,
        fragment,
        scope: 'milestone',
        milestoneId,
        unitId: null,
        name: segments.slice(1).join('/'),
        taskScopeName: source.scope === 'task' ? segments.join('/') : null,
      });
      continue;
    }
    if (source.scope === 'unit' && source.unitId) {
      resolved.set(raw, {
        raw,
        fragment,
        scope: 'unit',
        milestoneId: null,
        unitId: source.unitId,
        name: segments.join('/'),
      });
      continue;
    }
    resolved.set(raw, {
      raw,
      fragment,
      scope: 'task',
      milestoneId: null,
      unitId: null,
      name: segments.join('/'),
    });
  }
  return [...resolved.values()];
}

export function isKFactoryDocumentTargetInSourceScope(
  target: KFactoryResolvedDocumentTarget,
  source: KFactoryDocumentLinkScope
) {
  if (target.scope === 'milestone') {
    return source.scope === 'milestone' && source.milestoneId === target.milestoneId;
  }
  if (target.scope === 'unit') {
    return source.scope === 'unit' && source.unitId === target.unitId;
  }
  return source.scope === 'task';
}

export function findKFactoryDocumentForTarget(
  documents: readonly KFactoryDocumentSummary[],
  target: KFactoryResolvedDocumentTarget
) {
  if (target.taskScopeName) {
    const taskDocument = documents.find(
      document => document.scope === 'task' && document.name === target.taskScopeName
    );
    if (taskDocument) return taskDocument;
  }
  return (
    documents.find(document => {
      if (document.name !== target.name) return false;
      if (target.scope === 'milestone') {
        return document.scope === 'milestone' && document.milestoneId === target.milestoneId;
      }
      if (target.scope === 'unit') {
        return document.scope === 'unit' && document.unitId === target.unitId;
      }
      return document.scope === 'task';
    }) ?? null
  );
}

export function toKFactoryDocumentLinkTarget(
  document: KFactoryDocumentSummary,
  fragment = ''
): KFactoryDocumentLinkTarget {
  return {
    documentId: document.id,
    revisionId: document.currentRevision.id,
    mediaType: document.currentRevision.mediaType,
    milestoneId: document.scope === 'milestone' ? (document.milestoneId ?? null) : null,
    unitId: document.scope === 'unit' ? document.unitId : null,
    fragment,
  };
}

export function kfactoryDocumentLinkScope(
  document: Pick<KFactoryDocumentSummary, 'scope' | 'milestoneId' | 'unitId' | 'name'>
): KFactoryDocumentLinkScope {
  if (document.scope === 'milestone') {
    return {
      scope: 'milestone',
      milestoneId: document.milestoneId ?? null,
      name: document.name,
    };
  }
  if (document.scope === 'unit') {
    return { scope: 'unit', unitId: document.unitId, name: document.name };
  }
  return { scope: 'task', name: document.name };
}
