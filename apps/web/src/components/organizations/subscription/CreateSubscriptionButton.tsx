import { useOrganizationTrial } from '@/app/api/organizations/hooks';
import { Button } from '@/components/Button';
import { usePostHog } from 'posthog-js/react';
import { useState } from 'react';
import { UpgradeTrialDialog } from '../UpgradeTrialDialog';

type Props = React.PropsWithChildren<{
  organizationId: string;
  variant?: React.ComponentProps<typeof Button>['variant'];
  className?: string;
}>;

export function CreateSubscriptionButton(props: Props) {
  const { organizationId, variant = 'primary', className } = props;
  const { data: trial, isLoading, isError } = useOrganizationTrial(organizationId);
  const [dialogOpen, setDialogOpen] = useState(false);
  const hog = usePostHog();

  if (isLoading) {
    return (
      <Button disabled variant={variant} className={className}>
        {props.children || 'Loading...'}
      </Button>
    );
  }
  if (isError || !trial) return null;
  const checkoutOrganization = trial.checkoutOrganization;
  if (!checkoutOrganization) {
    return trial.isParentManaged ? (
      <p className="text-muted-foreground text-sm">
        {trial.status === 'subscribed'
          ? 'Your parent organization manages the subscription.'
          : "Contact your parent organization's billing owner to subscribe."}
      </p>
    ) : null;
  }

  const buttonText = 'Create a subscription';

  const onClick = () => {
    hog?.capture('create_subscription_clicked', { organizationId: checkoutOrganization.id });
    setDialogOpen(true);
  };

  return (
    <>
      <Button onClick={onClick} variant={variant} className={className}>
        {props.children ? props.children : buttonText}
      </Button>
      {dialogOpen && (
        <UpgradeTrialDialog
          open={dialogOpen}
          onOpenChange={setDialogOpen}
          organizationId={checkoutOrganization.id}
          organizationName={checkoutOrganization.name}
          currentPlan={checkoutOrganization.plan}
        />
      )}
    </>
  );
}
