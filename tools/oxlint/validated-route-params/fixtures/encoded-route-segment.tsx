import { type Href } from 'expo-router';

import { encodeRouteSegment } from '@/lib/route-params';

declare const id: string;
declare const orgId: string;
declare const condition: boolean;
declare const item: { readonly id: string };
declare const segments: readonly string[];

const encodedId = encodeRouteSegment(id);
const joinedSegments = segments.map(segment => encodeURIComponent(segment)).join('/');

const encodedDirect = `/(app)/items/${encodeRouteSegment(id)}` as Href;
const encodedUriComponent = `/(app)/items/${encodeURIComponent(id)}` as Href;
const encodedBinding = `/(app)/items/${encodedId}` as Href;
const encodedMapBinding = `/(app)/items/${joinedSegments}` as Href;
const encodedMapDirect =
  `/(app)/items/${segments.map(segment => encodeRouteSegment(segment)).join('/')}` as Href;
const encodedTernary = (
  condition ? `/(app)/items/${encodeRouteSegment(id)}` : `/(app)/items/${encodeURIComponent(id)}`
) as Href;
const encodedRepeatedBinding = (
  condition ? `/(app)/items/${encodedId}` : `/(app)/items/${encodedId}`
) as Href;
const encodedRepeatedLogical = `/(app)/items/${encodedId ?? encodedId}` as Href;
const queryOnly = `/(app)/items?next=${id}` as Href;
const fragmentOnly = `/(app)/items#section-${id}` as Href;
const queryPathLike = `/(app)/items?redirect=/${id}` as Href;
const staticOnly = `/(app)/items/settings` as Href;

const rawDirect = `/(app)/items/${id}` as Href; // reported
const rawMulti = `/(app)/orgs/${encodeRouteSegment(orgId)}/items/${item.id}` as Href; // reported
const rawTernary = (condition ? `/(app)/items/${id}` : '/(app)/items') as Href; // reported
const rawBeforeQuery = `/(app)/items/${id}/details?tag=x` as Href; // reported

export {
  encodedBinding,
  encodedDirect,
  encodedMapBinding,
  encodedMapDirect,
  encodedRepeatedBinding,
  encodedRepeatedLogical,
  encodedTernary,
  encodedUriComponent,
  fragmentOnly,
  queryOnly,
  queryPathLike,
  rawBeforeQuery,
  rawDirect,
  rawMulti,
  rawTernary,
  staticOnly,
};
