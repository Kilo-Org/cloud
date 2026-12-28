import Link from 'next/link';
import { Plus } from 'lucide-react';
import { Button } from '@/components/ui/button';

export function NewOrganizationButton() {
  return (
    <Button asChild className="min-h-11 sm:min-h-9 sm:pointer-coarse:min-h-11">
      <Link href="/organizations/new">
        <Plus aria-hidden="true" />
        Create organization
      </Link>
    </Button>
  );
}
