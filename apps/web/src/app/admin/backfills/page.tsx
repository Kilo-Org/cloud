import { BreadcrumbItem, BreadcrumbPage } from '@/components/ui/breadcrumb';
import { Card } from '@/components/ui/card';
import AdminPage from '../components/AdminPage';
import { BackfillRow } from './BackfillRow';

const breadcrumbs = (
  <>
    <BreadcrumbItem>
      <BreadcrumbPage>Backfills</BreadcrumbPage>
    </BreadcrumbItem>
  </>
);

export default function BackfillsPage() {
  return (
    <AdminPage breadcrumbs={breadcrumbs}>
      <div className="w-full min-w-0 space-y-3">
        <p className="text-muted-foreground text-sm">
          Backfills run automatically on a schedule. Run a batch now to process up to 50,000 users.
        </p>
        <Card className="@container divide-y">
          <BackfillRow job="normalized-email" title="Normalized email">
            Lowercase addresses, strip + aliases and remove dots from Gmail usernames.
          </BackfillRow>
          <BackfillRow job="email-domain" title="Email domain">
            Extract the registrable domain (eTLD+1), e.g. example.co.uk from mail.example.co.uk.
          </BackfillRow>
          <BackfillRow job="block-blacklisted-domains" title="Blacklisted domains">
            Block users with a blacklisted email domain who aren’t already blocked.
          </BackfillRow>
          <BackfillRow job="blocked-at" title="Block timestamp">
            Estimate missing blocked_at from updated_at. Skip deleted users and leave the blocker
            unknown.
          </BackfillRow>
          <BackfillRow job="blocked-user-pepper" title="Blocked user pepper">
            Set missing peppers for blocked users to revoke their existing API and device tokens.
          </BackfillRow>
          <BackfillRow job="safety-identifiers" title="Safety identifiers">
            Fill missing OpenRouter and Vercel safety identifiers without changing existing ones.
          </BackfillRow>
        </Card>
      </div>
    </AdminPage>
  );
}
