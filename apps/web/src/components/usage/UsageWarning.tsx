import { Info } from 'lucide-react';

export function UsageWarning() {
  return (
    <div role="note" className="text-muted-foreground flex items-start gap-2 text-sm leading-5">
      <Info aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
      <p>
        Usage includes Kilo Gateway activity only. Usage sent through the Kilo Code extension to
        third-party API providers is not included.
      </p>
    </div>
  );
}
