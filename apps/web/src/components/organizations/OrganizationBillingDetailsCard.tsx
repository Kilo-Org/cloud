'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { Plus, Receipt, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  useAddOrganizationTaxId,
  useDeleteOrganizationTaxId,
  useOrganizationBillingDetails,
  useUpdateOrganizationBillingCustomer,
} from '@/app/api/organizations/hooks';
import {
  STRIPE_TAX_ID_TYPES,
  type BillingAddress,
} from '@kilocode/web-shared/lib/organizations/billing-details';

const ADDRESS_FIELDS: ReadonlyArray<{
  key: keyof BillingAddress;
  label: string;
  autoComplete: string;
}> = [
  { key: 'line1', label: 'Address line 1', autoComplete: 'address-line1' },
  { key: 'line2', label: 'Address line 2', autoComplete: 'address-line2' },
  { key: 'city', label: 'City', autoComplete: 'address-level2' },
  { key: 'state', label: 'State / Province', autoComplete: 'address-level1' },
  { key: 'postal_code', label: 'Postal code', autoComplete: 'postal-code' },
  { key: 'country', label: 'Country code', autoComplete: 'country' },
];

const EMPTY_ADDRESS: BillingAddress = {
  line1: '',
  line2: '',
  city: '',
  state: '',
  postal_code: '',
  country: '',
};

type BillingDetailsAddress = {
  line1: string | null;
  line2: string | null;
  city: string | null;
  state: string | null;
  postal_code: string | null;
  country: string | null;
};

function formAddress(address: BillingDetailsAddress): BillingAddress {
  return {
    line1: address.line1 ?? '',
    line2: address.line2 ?? '',
    city: address.city ?? '',
    state: address.state ?? '',
    postal_code: address.postal_code ?? '',
    country: address.country ?? '',
  };
}

export function OrganizationBillingDetailsCard({ organizationId }: { organizationId: string }) {
  const id = useId();
  const details = useOrganizationBillingDetails(organizationId);
  const updateCustomer = useUpdateOrganizationBillingCustomer();
  const addTaxId = useAddOrganizationTaxId();
  const deleteTaxId = useDeleteOrganizationTaxId();

  const [name, setName] = useState('');
  const [address, setAddress] = useState<BillingAddress>(EMPTY_ADDRESS);
  const [taxType, setTaxType] = useState<(typeof STRIPE_TAX_ID_TYPES)[number]>('eu_vat');
  const [taxValue, setTaxValue] = useState('');
  const seeded = useRef(false);
  const ready = details.data !== undefined;

  useEffect(() => {
    if (!details.data || seeded.current) return;
    seeded.current = true;
    setName(details.data.name ?? '');
    setAddress(formAddress(details.data.address));
  }, [details.data]);

  const handleSave = async () => {
    if (!name.trim()) {
      toast.error('Legal name is required');
      return;
    }
    try {
      const updated = await updateCustomer.mutateAsync({
        organizationId,
        name: name.trim(),
        address,
      });
      setName(updated.name ?? '');
      setAddress(formAddress(updated.address));
      seeded.current = true;
      toast.success('Billing details updated');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Failed to update billing details');
    }
  };

  const handleAddTaxId = async () => {
    if (!taxValue.trim()) {
      toast.error('Enter a tax ID value');
      return;
    }
    try {
      await addTaxId.mutateAsync({
        organizationId,
        type: taxType,
        value: taxValue.trim(),
      });
      setTaxValue('');
      toast.success('Tax ID added');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Failed to add tax ID');
    }
  };

  const handleDeleteTaxId = async (taxId: string) => {
    try {
      await deleteTaxId.mutateAsync({ organizationId, taxId });
      toast.success('Tax ID removed');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Failed to remove tax ID');
    }
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Receipt className="h-5 w-5" />
          Billing Details
        </CardTitle>
        <CardDescription>
          Legal name, address, and tax IDs shown on invoices and receipts.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        {details.isError ? (
          <div className="space-y-3">
            <Alert variant="destructive">
              <AlertTitle>Could not load billing details</AlertTitle>
              <AlertDescription>
                {details.error instanceof Error && details.error.message
                  ? details.error.message
                  : 'Try again in a moment.'}
              </AlertDescription>
            </Alert>
            <Button
              type="button"
              variant="outline"
              disabled={details.isFetching}
              onClick={() => void details.refetch()}
            >
              {details.isFetching ? 'Retrying…' : 'Retry'}
            </Button>
          </div>
        ) : (
          <>
            <div className="space-y-4">
              <div className="space-y-2">
                <Label htmlFor={`${id}-name`}>Legal name</Label>
                <Input
                  id={`${id}-name`}
                  value={name}
                  maxLength={200}
                  autoComplete="organization"
                  disabled={!ready}
                  onChange={event => setName(event.target.value)}
                />
              </div>

              <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                {ADDRESS_FIELDS.map(field => (
                  <div key={field.key} className="space-y-2">
                    <Label htmlFor={`${id}-${field.key}`}>{field.label}</Label>
                    <Input
                      id={`${id}-${field.key}`}
                      value={address[field.key]}
                      maxLength={field.key === 'country' ? 2 : 200}
                      autoComplete={field.autoComplete}
                      disabled={!ready}
                      onChange={event =>
                        setAddress(current => ({
                          ...current,
                          [field.key]:
                            field.key === 'country'
                              ? event.target.value.toUpperCase()
                              : event.target.value,
                        }))
                      }
                    />
                  </div>
                ))}
              </div>

              <Button
                type="button"
                onClick={handleSave}
                disabled={!ready || updateCustomer.isPending || !name.trim()}
              >
                {updateCustomer.isPending ? 'Saving…' : 'Save billing details'}
              </Button>
            </div>

            <div className="space-y-3 border-t pt-4">
              <div>
                <p className="text-sm font-medium">Tax IDs</p>
                <p className="text-muted-foreground text-sm">
                  Up to five tax IDs. Used to calculate tax on invoices.
                </p>
              </div>

              {!ready ? (
                <p className="text-muted-foreground text-sm">Loading tax IDs…</p>
              ) : details.data.taxIds.length ? (
                <ul className="space-y-2">
                  {details.data.taxIds.map(taxId => (
                    <li
                      key={taxId.id}
                      className="flex items-center justify-between gap-3 rounded-md border px-3 py-2 text-sm"
                    >
                      <span>
                        <span className="font-medium uppercase">{taxId.type}</span>
                        <span className="text-muted-foreground ml-2">{taxId.value}</span>
                      </span>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={!ready || deleteTaxId.isPending}
                        onClick={() => handleDeleteTaxId(taxId.id)}
                        aria-label={`Remove ${taxId.type} tax ID`}
                      >
                        <Trash2 className="h-4 w-4" />
                      </Button>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-muted-foreground text-sm">No tax IDs added.</p>
              )}

              <div className="flex flex-col gap-2 sm:flex-row">
                <Select
                  value={taxType}
                  onValueChange={value => setTaxType(value as (typeof STRIPE_TAX_ID_TYPES)[number])}
                >
                  <SelectTrigger className="sm:w-56" aria-label="Tax ID type" disabled={!ready}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {STRIPE_TAX_ID_TYPES.map(type => (
                      <SelectItem key={type} value={type}>
                        {type.toUpperCase()}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Input
                  value={taxValue}
                  maxLength={100}
                  placeholder="Tax ID value"
                  aria-label="Tax ID value"
                  disabled={!ready}
                  onChange={event => setTaxValue(event.target.value)}
                />
                <Button
                  type="button"
                  variant="outline"
                  onClick={handleAddTaxId}
                  disabled={!ready || addTaxId.isPending || !taxValue.trim()}
                >
                  <Plus className="mr-2 h-4 w-4" />
                  Add
                </Button>
              </div>
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}
