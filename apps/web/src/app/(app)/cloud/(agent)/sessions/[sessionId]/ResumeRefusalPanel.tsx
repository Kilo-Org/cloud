import React from 'react';
import Link from 'next/link';
import { Button } from '@/components/ui/button';
import {
  SESSION_RESUME_REFUSAL_HREF,
  type SessionResumeRefusal,
} from '@/lib/cloud-agent/session-resume-target';

/** Terminal denial: the link points at a session this account may not open. */
export function ResumeRefusalPanel({ refusal }: { refusal: SessionResumeRefusal }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
      <div className="space-y-1">
        <h1 className="text-base font-medium">{refusal.heading}</h1>
        <p className="text-muted-foreground text-sm">{refusal.message}</p>
      </div>
      <Button variant="secondary" size="sm" asChild>
        <Link href={SESSION_RESUME_REFUSAL_HREF}>Back to sessions</Link>
      </Button>
    </div>
  );
}
