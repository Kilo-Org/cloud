import Link from 'next/link';
import { Plus } from 'lucide-react';
import { Button } from '@/components/ui/button';

export function NewOrganizationButton() {
  return (
    <Button asChild size="lg" className="min-h-11">
      <Link href="/organizations/new">
        <Plus aria-hidden="true" />
        Create organization
      </Link>
    </Button>
  );
}
