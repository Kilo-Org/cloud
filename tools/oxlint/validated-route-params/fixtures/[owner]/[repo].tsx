import { useLocalSearchParams } from 'expo-router';
import { useRef } from 'react';

import { legalDocumentFromParam } from '@/components/legal/legal-document-param';
import { parseProviderPrRoute } from '@/lib/pr-review/provider-pr-ref';
import { parseParam, parsePositiveIntParam } from '@/lib/route-params';

const schema = { safeParse: (_value: unknown) => _value };

export function Destructured() {
  const { owner: rawOwner, repo: rawRepo } = useLocalSearchParams<{
    owner: string;
    repo: string;
  }>();
  const template = `${rawOwner}`; // reported
  const ref = useRef(rawRepo); // reported
  const comparison = rawOwner === 'x'; // reported
  const member = rawRepo.length; // reported
  const parsed = parseInt(rawOwner); // reported
  const a = parseParam(rawOwner);
  const b = parseParam(rawRepo, ['a']);
  const c = parsePositiveIntParam(rawOwner);
  const d = parseProviderPrRoute(rawOwner);
  const e = legalDocumentFromParam(rawRepo);
  const f = schema.safeParse(rawOwner);
  return [template, ref, comparison, member, parsed, a, b, c, d, e, f];
}

export function ParamsObject() {
  const params = useLocalSearchParams<{ owner: string; repo: string }>();
  const member = params.owner.length; // reported
  const indexed = params['repo']; // reported
  const a = parseParam(params.owner);
  const b = parseParam(params['repo']);
  return [member, indexed, a, b];
}

export function DestructuredFromParams() {
  const params = useLocalSearchParams<{ owner: string; repo: string }>();
  const { owner, repo } = params;
  const member = owner.length; // reported
  const b = parseParam(repo);
  return [member, b];
}

export function DirectMember() {
  const member = useLocalSearchParams<{ owner: string }>().owner; // reported
  const parsed = parseParam(useLocalSearchParams<{ owner: string }>().owner);
  return [member, parsed];
}

export function JsxProp({ Child }: { Child: (props: { owner: string }) => null }) {
  const { owner } = useLocalSearchParams<{ owner: string }>();
  return <Child owner={owner} />; // reported
}
