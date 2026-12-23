import { Info } from 'lucide-react';

export function PermissionPolicyGuidance() {
  return (
    <section
      aria-label="How organization permissions combine"
      className="mt-4 grid gap-2 rounded-lg border bg-surface-raised p-3"
    >
      <h3 className="type-label flex items-center gap-2 font-medium">
        <Info className="size-4 text-muted-foreground" aria-hidden />
        How organization permissions combine
      </h3>
      <ul className="type-label grid list-disc gap-1 pl-5 text-muted-foreground">
        <li>
          <span className="text-foreground font-medium">Allow</span> only means the organization
          does not restrict the action. It does not force execution: local, MDM, sandbox, hard-agent
          or another managed layer may still ask or deny.
        </li>
        <li>
          <span className="text-foreground font-medium">All OS</span> is the baseline. Matching
          Linux, macOS or Windows rules are added to it. An OS-specific{' '}
          <span className="text-foreground font-medium">Allow</span> cannot relax an All OS Ask or
          Deny.
        </li>
      </ul>
    </section>
  );
}
