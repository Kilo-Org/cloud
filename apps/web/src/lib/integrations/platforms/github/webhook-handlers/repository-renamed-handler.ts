import { NextResponse } from 'next/server';
import { renameGitHubInstallationRepository } from '@/lib/integrations/db/github-installations';
import type { RepositoryRenamedPayload } from '../webhook-schemas';
import type { GitHubAppType } from '../app-selector';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';

export async function handleRepositoryRenamed(
  payload: RepositoryRenamedPayload,
  appType: GitHubAppType
) {
  const installationId = payload.installation.id.toString();
  const updated = await renameGitHubInstallationRepository({
    installationId,
    appType,
    repository: {
      id: payload.repository.id,
      name: payload.repository.name,
      full_name: payload.repository.full_name,
      ...(payload.repository.private !== undefined ? { private: payload.repository.private } : {}),
    },
  });

  logExceptInTest('GitHub repository renamed:', {
    installation_id: installationId,
    repository_id: payload.repository.id,
    updated,
  });

  return NextResponse.json({ message: 'Repository renamed' }, { status: 200 });
}
