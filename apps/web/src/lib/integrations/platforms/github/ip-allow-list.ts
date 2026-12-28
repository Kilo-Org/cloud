export function isGitHubIpAllowListDenial(error: unknown): boolean {
  return (
    error instanceof Error &&
    'status' in error &&
    error.status === 403 &&
    (('ipAllowListDenied' in error && error.ipAllowListDenied === true) ||
      error.message.toLowerCase().includes('organization has an ip allow list enabled'))
  );
}
