import { useEffect, useId, useRef, useState } from 'react';
import { ChevronRight, ClipboardPaste, Upload } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import {
  MAX_KILO_CONFIG_BYTES,
  parseKiloPermissions,
  permissionScopeLabels,
  permissionScopes,
  type PermissionScope,
} from './permission-policy-json';

type Result<T> = { ok: true; value: T } | { ok: false; error: string };
type ImportedPermissions = Extract<ReturnType<typeof parseKiloPermissions>, { ok: true }>['value'];

export function KiloPermissionsImport<T>({
  busy,
  currentDocument,
  apply,
  onApply,
  onRawError,
  shellDescription,
}: {
  busy: boolean;
  currentDocument: () => Result<T>;
  apply: (
    document: T,
    scope: PermissionScope,
    imported: ImportedPermissions,
    mode: 'add' | 'replace'
  ) => Result<T>;
  onApply: (document: T) => void;
  onRawError: (error: string | null) => void;
  shellDescription: string;
}) {
  const id = useId();
  const fileInput = useRef<HTMLInputElement>(null);
  const importButton = useRef<HTMLButtonElement>(null);
  const importReviewHeading = useRef<HTMLHeadingElement>(null);
  const focusReviewOnPasteClose = useRef(false);
  const [importScope, setImportScope] = useState<PermissionScope>('all');
  const [importError, setImportError] = useState<string | null>(null);
  const [importStatus, setImportStatus] = useState<string | null>(null);
  const [reading, setReading] = useState(false);
  const [importPickerOpen, setImportPickerOpen] = useState(false);
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasteText, setPasteText] = useState('');
  const [pasteError, setPasteError] = useState<string | null>(null);
  const [pending, setPending] = useState<{
    name: string;
    rules: ImportedPermissions;
  } | null>(null);

  useEffect(() => {
    if (pending && !focusReviewOnPasteClose.current) importReviewHeading.current?.focus();
  }, [pending]);

  function stageImport(text: string, name: string): string | null {
    const parsed = parseKiloPermissions(text);
    if (!parsed.ok) return parsed.error;
    setPending({ name, rules: parsed.value });
    setImportStatus(null);
    setImportError(null);
    return null;
  }

  async function readImport(file: File) {
    setPending(null);
    setImportStatus(null);
    setImportError(null);
    if (file.size > MAX_KILO_CONFIG_BYTES) {
      setImportError('Choose a Kilo configuration file under 256 KB.');
      return;
    }
    setReading(true);
    try {
      const error = stageImport(await file.text(), file.name);
      if (error) setImportError(error);
    } catch {
      setImportError('Unable to read this file. Choose a valid Kilo JSON or JSONC configuration.');
    } finally {
      setReading(false);
    }
  }

  function changePasteOpen(open: boolean) {
    setPasteOpen(open);
    if (!open) {
      setPasteText('');
      setPasteError(null);
    }
  }

  function applyImport(mode: 'add' | 'replace') {
    if (!pending) return;
    const current = currentDocument();
    if (!current.ok) {
      setImportError('Fix the current policy in JSON before importing.');
      onRawError(current.error);
      return;
    }
    const result = apply(current.value, importScope, pending.rules, mode);
    if (!result.ok) {
      setImportError(result.error);
      return;
    }
    onApply(result.value);
    setPending(null);
    setImportError(null);
    onRawError(null);
    setImportStatus(
      `Imported into ${permissionScopeLabels[importScope]}. Review the draft before saving.`
    );
    importButton.current?.focus();
  }

  return (
    <>
      <div className="justify-self-end">
        <input
          type="file"
          ref={fileInput}
          aria-label="Kilo configuration file"
          accept=".json,.jsonc,application/json"
          hidden
          onChange={event => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = '';
            if (file) void readImport(file);
          }}
        />
        <Popover open={importPickerOpen} onOpenChange={setImportPickerOpen}>
          <Tooltip>
            <TooltipTrigger asChild>
              <PopoverTrigger asChild>
                <Button
                  ref={importButton}
                  type="button"
                  variant="outline"
                  size="icon-sm"
                  aria-label={reading ? 'Reading permissions file' : 'Import permissions'}
                  disabled={busy || reading}
                >
                  <Upload aria-hidden="true" />
                </Button>
              </PopoverTrigger>
            </TooltipTrigger>
            <TooltipContent sideOffset={5} className="z-[80]">
              Import permissions
            </TooltipContent>
          </Tooltip>
          <PopoverContent
            align="end"
            aria-label="Import permissions options"
            className="z-[70] p-1"
            onCloseAutoFocus={event => {
              if (pasteOpen || document.activeElement === importReviewHeading.current) {
                event.preventDefault();
              }
            }}
          >
            {[
              {
                label: 'Paste from clipboard',
                description: 'Paste a Kilo JSON or JSONC configuration.',
                Icon: ClipboardPaste,
                select: () => changePasteOpen(true),
              },
              {
                label: 'Upload file',
                description: 'Choose a Kilo JSON or JSONC file.',
                Icon: Upload,
                select: () => fileInput.current?.click(),
              },
            ].map(({ label, description, Icon, select }) => (
              <button
                key={label}
                type="button"
                className="hover:bg-surface-hover focus-visible:bg-surface-hover flex w-full cursor-pointer items-center gap-3 rounded-md px-3 py-2 text-left"
                onClick={() => {
                  setImportPickerOpen(false);
                  select();
                }}
              >
                <Icon aria-hidden="true" className="text-muted-foreground size-4 shrink-0" />
                <span className="min-w-0 flex-1">
                  <span className="type-body block font-medium">{label}</span>
                  <span className="type-label text-muted-foreground block">{description}</span>
                </span>
                <ChevronRight
                  aria-hidden="true"
                  className="text-muted-foreground size-4 shrink-0"
                />
              </button>
            ))}
          </PopoverContent>
        </Popover>
      </div>

      <Dialog open={pasteOpen} onOpenChange={changePasteOpen}>
        <DialogContent
          className="z-[71]"
          overlayClassName="z-[70]"
          onCloseAutoFocus={event => {
            event.preventDefault();
            const target = focusReviewOnPasteClose.current ? importReviewHeading : importButton;
            focusReviewOnPasteClose.current = false;
            target.current?.focus();
          }}
        >
          <DialogHeader>
            <DialogTitle>Paste from clipboard</DialogTitle>
            <DialogDescription>
              Paste a Kilo JSON or JSONC configuration. Only its top-level permission rules will be
              imported.
            </DialogDescription>
          </DialogHeader>
          <form
            className="grid gap-4"
            onSubmit={event => {
              event.preventDefault();
              if (busy || !pasteText.trim()) return;
              if (
                pasteText.length > MAX_KILO_CONFIG_BYTES ||
                new TextEncoder().encode(pasteText).byteLength > MAX_KILO_CONFIG_BYTES
              ) {
                setPasteError('Paste a Kilo configuration under 256 KB.');
                return;
              }
              const error = stageImport(pasteText, 'Pasted configuration');
              if (error) setPasteError(error);
              else {
                focusReviewOnPasteClose.current = true;
                changePasteOpen(false);
              }
            }}
          >
            <div className="grid gap-1.5">
              <Label htmlFor={`${id}-paste`}>Kilo configuration</Label>
              <Textarea
                id={`${id}-paste`}
                rows={6}
                spellCheck={false}
                className="max-h-[40dvh] font-mono"
                value={pasteText}
                aria-invalid={!!pasteError}
                aria-describedby={pasteError ? `${id}-paste-error` : undefined}
                onChange={event => {
                  setPasteText(event.target.value);
                  setPasteError(null);
                }}
              />
              {pasteError && (
                <p
                  id={`${id}-paste-error`}
                  role="alert"
                  className="type-label text-status-destructive wrap-anywhere"
                >
                  {pasteError}
                </p>
              )}
            </div>
            <DialogFooter className="gap-2 sm:space-x-0">
              <DialogClose asChild>
                <Button type="button" variant="outline">
                  Cancel
                </Button>
              </DialogClose>
              <Button type="submit" disabled={busy || !pasteText.trim()}>
                Import
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {pending && (
        <section
          aria-labelledby={`${id}-import-title`}
          className="bg-muted/30 col-span-full mt-1 grid gap-2 rounded-md border p-3"
        >
          <h3
            ref={importReviewHeading}
            id={`${id}-import-title`}
            tabIndex={-1}
            className="type-body rounded-sm font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            Import into {permissionScopeLabels[importScope]}
          </h3>
          <p className="type-label text-muted-foreground wrap-anywhere">
            <code>{pending.name}</code>: Add keeps existing rules and stops on conflicts. Replace
            clears the selected scope before importing. Other scopes stay unchanged.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <Label htmlFor={`${id}-import-scope`}>Import destination</Label>
            <Select
              value={importScope}
              disabled={busy}
              onValueChange={value => {
                const scope = permissionScopes.find(scope => scope === value);
                if (scope) {
                  setImportScope(scope);
                  setImportError(null);
                }
              }}
            >
              <SelectTrigger id={`${id}-import-scope`} size="sm">
                <SelectValue />
              </SelectTrigger>
              <SelectContent className="z-[70]">
                {permissionScopes.map(scope => (
                  <SelectItem key={scope} value={scope}>
                    {permissionScopeLabels[scope]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          {pending.rules.shell && (
            <p className="type-label text-muted-foreground">{shellDescription}</p>
          )}
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => applyImport('add')}
            >
              Add rules
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => applyImport('replace')}
            >
              Replace rules
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                setPending(null);
                setImportError(null);
                importButton.current?.focus();
              }}
            >
              Cancel import
            </Button>
          </div>
        </section>
      )}
      {importStatus && (
        <p role="status" className="type-label text-muted-foreground col-span-full">
          {importStatus}
        </p>
      )}
      {importError && (
        <p role="alert" className="type-label text-status-destructive col-span-full wrap-anywhere">
          {importError}
        </p>
      )}
    </>
  );
}
