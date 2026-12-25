import { useGlobalSearchParams, useLocalSearchParams } from 'expo-router';

import { legalDocumentFromParam } from '@/components/legal/legal-document-param';
import { parseProviderPrRoute } from '@/lib/pr-review/provider-pr-ref';
import { parseParam, parsePositiveIntParam } from '@/lib/route-params';

const schema = { safeParse: (_value: unknown) => _value };

export default function ValidScreen() {
  const { id, optional } = useLocalSearchParams<{ id: string; optional?: string }>();
  const global = useGlobalSearchParams<{ other?: string }>();
  const a = parseParam(id);
  const b = parsePositiveIntParam(id);
  const c = parseProviderPrRoute(id);
  const d = legalDocumentFromParam(id);
  const e = schema.safeParse(id);
  const f = optional?.trim();
  const g = global.other?.trim();
  return [a, b, c, d, e, f, g];
}
