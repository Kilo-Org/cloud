import Link from 'next/link';
import { Card, CardContent } from '@/components/ui/card';
import { Plus } from 'lucide-react';

export function NewOrganizationCard() {
  return (
    <Link
      href="/organizations/new"
      className="group block w-full min-w-0 rounded-xl focus-visible:ring-[3px] focus-visible:ring-ring focus-visible:outline-none"
    >
      <Card className="hover:border-border-strong hover:bg-surface-hover w-full min-w-0 border-2 border-dashed transition-colors duration-150 motion-reduce:transition-none">
        <CardContent className="p-4 sm:p-6">
          <div className="flex min-w-0 flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex min-w-0 flex-1 items-start gap-3 sm:items-center sm:gap-4">
              <div className="shrink-0">
                <div className="bg-surface-overlay text-foreground border-border flex h-12 w-12 items-center justify-center rounded-lg border">
                  <Plus className="h-6 w-6" aria-hidden="true" />
                </div>
              </div>
              <div className="min-w-0 flex-1">
                <h3 className="text-foreground text-lg font-semibold break-words">
                  Create new organization
                </h3>
                <p className="text-muted-foreground mt-1 text-sm">
                  Set up a new organization to collaborate with your team
                </p>
              </div>
            </div>
            <span className="text-muted-foreground group-hover:text-foreground group-focus-visible:text-foreground inline-flex min-h-11 shrink-0 items-center self-start text-sm font-medium whitespace-nowrap transition-colors duration-150 motion-reduce:transition-none sm:self-center">
              Get started →
            </span>
          </div>
        </CardContent>
      </Card>
    </Link>
  );
}
