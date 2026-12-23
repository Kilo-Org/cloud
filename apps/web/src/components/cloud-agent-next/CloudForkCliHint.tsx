'use client';

type CloudForkCliHintProps = {
  /** Organization context the hint renders in; omitted for personal sessions. */
  organizationId?: string;
};

export function CloudForkCliHint({ organizationId }: CloudForkCliHintProps) {
  return (
    <div className="text-muted-foreground space-y-1 text-xs">
      <p>
        Sign in to the same Kilo account in the CLI with{' '}
        <code className="text-foreground font-mono">kilo auth login</code> before running this
        command.
      </p>
      {organizationId ? (
        <p>Your signed-in account must also have access to the organization.</p>
      ) : null}
    </div>
  );
}
