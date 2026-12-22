import Link from 'next/link';
import { Button } from '@/components/ui/button';

export function NewOrganizationButton() {
  return (
    <Button asChild size="lg" className="min-h-11 w-full sm:w-auto">
      <Link href="/organizations/new">Create organization</Link>
    </Button>
  );
}
