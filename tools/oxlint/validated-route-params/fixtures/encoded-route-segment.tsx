import { type Href } from 'expo-router';

import { BRIEFING_PATH } from '@/lib/agent-briefing';
import { CONSENT_ROUTE_HREF } from '@/lib/gate-routes';
import { encodeRouteSegment } from '@/lib/route-params';
import { SESSION_HREF_PREFIX } from '@/lib/system-search-families';

declare const id: string;
declare const orgId: string;
declare const condition: boolean;
declare const item: { readonly id: string };
declare const segments: readonly string[];
declare const root: string;

const ROUTE_PREFIX = '/(app)/items/';
const nestedBase = `${ROUTE_PREFIX}${encodeRouteSegment(id)}/`;
const encodedId = encodeRouteSegment(id);
const joinedSegments = segments.map(segment => encodeRouteSegment(segment)).join('/');

const encodedDirect = `/(app)/items/${encodeRouteSegment(id)}` as Href;
const encodedBinding = `/(app)/items/${encodedId}` as Href;
const encodedMapBinding = `/(app)/items/${joinedSegments}` as Href;
const encodedMapDirect =
  `/(app)/items/${segments.map(segment => encodeRouteSegment(segment)).join('/')}` as Href;
const encodedTernary = (
  condition ? `/(app)/items/${encodeRouteSegment(id)}` : `/(app)/items/${encodeRouteSegment(orgId)}`
) as Href;
const encodedRepeatedBinding = (
  condition ? `/(app)/items/${encodedId}` : `/(app)/items/${encodedId}`
) as Href;
const encodedRepeatedLogical = `/(app)/items/${encodedId ?? encodedId}` as Href;
const encodedPrefixConst = `${ROUTE_PREFIX}${encodeRouteSegment(id)}` as Href;
const encodedMidSegment = `/(app)/items/prefix-${encodeRouteSegment(id)}` as Href;
const queryOnly = `/(app)/items?next=${id}` as Href;
const fragmentOnly = `/(app)/items#section-${id}` as Href;
const queryPathLike = `/(app)/items?redirect=/${id}` as Href;
const queryAfterPrefix = `${ROUTE_PREFIX}?next=${id}` as Href;
const staticOnly = `/(app)/items/settings` as Href;
const staticHrefQuery = `${CONSENT_ROUTE_HREF}?mode=review` as Href;

const rawDirect = `/(app)/items/${id}` as Href; // reported
const rawMulti = `/(app)/orgs/${encodeRouteSegment(orgId)}/items/${item.id}` as Href; // reported
const rawTernary = (condition ? `/(app)/items/${id}` : '/(app)/items') as Href; // reported
const rawBeforeQuery = `/(app)/items/${id}/details?tag=x` as Href; // reported
const rawUriComponent = `/(app)/items/${encodeURIComponent(id)}` as Href; // reported
const rawPrefixConst = `${ROUTE_PREFIX}${id}` as Href; // reported
const rawMidSegment = `/(app)/items/prefix-${id}` as Href; // reported
const rawForcedMidSegmentNonRouteLike = `${encodeRouteSegment(root)}/prefix-${id}` as Href; // reported
const rawAfterStaticHref = `${CONSENT_ROUTE_HREF}/${id}` as Href; // reported
const rawMapUriComponent =
  `/(app)/items/${segments.map(segment => encodeURIComponent(segment)).join('/')}` as Href; // reported

function encodedSessionPath(sessionId: string): string {
  return `${SESSION_HREF_PREFIX}${encodeRouteSegment(sessionId)}?via=push`;
}

function rawSessionPath(sessionId: string): string {
  return `${SESSION_HREF_PREFIX}${sessionId}?via=push`; // reported
}

function rawNestedBasePath(itemId: string): string {
  return `${nestedBase}${itemId}`; // reported
}

function encodedBriefingPath(reportId: string): string {
  return `${BRIEFING_PATH}/${encodeRouteSegment(reportId)}`;
}

function rawBriefingPath(reportId: string): string {
  return `${BRIEFING_PATH}/${reportId}`; // reported
}

export {
  encodedBinding,
  encodedBriefingPath,
  encodedDirect,
  encodedMapBinding,
  encodedMapDirect,
  encodedMidSegment,
  encodedPrefixConst,
  encodedRepeatedBinding,
  encodedRepeatedLogical,
  encodedSessionPath,
  encodedTernary,
  fragmentOnly,
  queryAfterPrefix,
  queryOnly,
  queryPathLike,
  rawAfterStaticHref,
  rawBeforeQuery,
  rawBriefingPath,
  rawDirect,
  rawForcedMidSegmentNonRouteLike,
  rawMapUriComponent,
  rawMidSegment,
  rawMulti,
  rawNestedBasePath,
  rawPrefixConst,
  rawSessionPath,
  rawTernary,
  rawUriComponent,
  staticHrefQuery,
  staticOnly,
};
