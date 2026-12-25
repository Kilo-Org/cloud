import { useLocalSearchParams } from 'expo-router';

import { ModelCatalogDetailScreen } from '@/components/chat/model-catalog-detail-screen';
import { parseParam } from '@/lib/route-params';

export default function ModelCatalogDetailRoute() {
  const { owner: rawOwner, repo: rawRepo } = useLocalSearchParams<{
    owner: string;
    repo: string;
  }>();
  const owner = parseParam(rawOwner);
  const repo = parseParam(rawRepo);
  const id = owner === null || repo === null ? '' : `${owner}/${repo}`;
  return <ModelCatalogDetailScreen id={id} />;
}
