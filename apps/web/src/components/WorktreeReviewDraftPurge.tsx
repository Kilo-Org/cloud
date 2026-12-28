'use client';

import { useEffect } from 'react';
import { createWorktreeReviewPersistence } from '@/components/cloud-agent-next/worktree-review-persistence';

/**
 * Mounted by the authenticated app shell. Renders nothing; initializing the
 * persistence store sweeps expired worktree review drafts even when the user
 * does not open the cloud agent page.
 */
export function WorktreeReviewDraftPurge() {
  useEffect(() => {
    createWorktreeReviewPersistence();
  }, []);

  return null;
}
