'use client';

import { useEffect } from 'react';
import { sweepWorktreeReviewDraftsIfDue } from '@/components/cloud-agent-next/worktree-review-persistence';

/**
 * Mounted by the authenticated app shell. Renders nothing; when maintenance is
 * due, initializing the shared persistence store sweeps expired worktree review
 * drafts even when the user does not open the cloud agent page.
 */
export function WorktreeReviewDraftPurge() {
  useEffect(() => {
    void sweepWorktreeReviewDraftsIfDue();
  }, []);

  return null;
}
