import { Info } from 'lucide-react';

export function ByokPropagationNote() {
  return (
    <div className="flex items-start gap-2">
      <Info className="text-muted-foreground mt-0.5 size-4 shrink-0" />
      <p className="type-label text-muted-foreground">
        Changes to keys and connections can take up to a minute to apply to new requests.
      </p>
    </div>
  );
}
