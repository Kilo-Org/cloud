import { NextResponse } from 'next/server';
import { renameGitHubInstallationRepository } from '@/lib/integrations/db/github-installations';
import { fetchGitHubRepositoryById } from '@/lib/integrations/platforms/github/adapter';
import type { RepositoryRenamedPayload } from '../webhook-schemas';
import type { GitHubAppType } from '../app-selector';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';

export async function handleRepositoryRenamed(
  payload: RepositoryRenamedPayload,
  appType: GitHubAppType
) {
  const installationId = payload.installation.id.toString();
  // Fetch authoritative live metadata by immutable repository ID so out-of-order rename
  // deliveries cannot overwrite a newer name or visibility with stale webhook payload data.
  const liveRepository = await fetchGitHubRepositoryById(
    installationId,
    payload.repository.id,
    appType
  );
  if (!liveRepository) {
    logExceptInTest('GitHub repository unavailable during rename event:', {
      installation_id: installationId,
      repository_id: payload.repository.id,
    });
    return NextResponse.json({ message: 'Repository unavailable' }, { status: 200 });
  }

  const updated = await renameGitHubInstallationRepository({
    installationId,
    appType,
    repository: {
      id: liveRepository.id,
      name: liveRepository.name,
      full_name: liveRepository.full_name,
      private: liveRepository.private,
    },
  });

  logExceptInTest('GitHub repository renamed:', {
    installation_id: installationId,
    repository_id: liveRepository.id,
    updated,
  });

  return NextResponse.json({ message: 'Repository renamed' }, { status: 200 });
}
