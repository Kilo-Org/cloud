import { Info } from 'lucide-react';

export function ByokPropagationNote() {
  return (
    <div className="type-label text-muted-foreground flex items-start gap-1.5">
      <span className="flex h-[1lh] shrink-0 items-center">
        <Info className="size-3.5" />
      </span>
      <p>Changes to keys and connections can take up to a minute to apply to new requests.</p>
    </div>
  );
}
