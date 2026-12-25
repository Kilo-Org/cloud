'use client';

import { useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { NetworkSecretsEditor } from '@/components/cloud-agent-next/NetworkSecretsEditor';
import {
  buildNetworkSecretChanges,
  emptyNetworkSecretForm,
  hasPendingNetworkSecret,
  type NetworkSecretDraft,
} from '@/components/cloud-agent-next/network-secrets-form';
import type {
  ProfileVar,
  useProfileMutations,
  useCombinedProfileMutations,
} from '@/hooks/useCloudAgentProfiles';

type ProfileMutations =
  | ReturnType<typeof useProfileMutations>
  | ReturnType<typeof useCombinedProfileMutations>;

type NetworkSecretMutations = {
  setVars: Pick<ProfileMutations['setVars'], 'mutateAsync'>;
};

export function ProfileNetworkSecrets({
  profileId,
  organizationId,
  vars,
  mutations,
  readOnly,
}: {
  profileId: string;
  organizationId?: string;
  vars: ProfileVar[];
  mutations: NetworkSecretMutations;
  readOnly: boolean;
}) {
  const saved: NetworkSecretDraft[] = vars
    .filter(row => row.delivery === 'network')
    .map(row => ({ key: row.key, allowedHosts: row.allowedHosts ?? [], locations: ['header'] }));
  const [draft, setDraft] = useState<{
    baseline: NetworkSecretDraft[];
    rows: NetworkSecretDraft[];
  } | null>(null);
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState(emptyNetworkSecretForm);
  const changes = draft ? buildNetworkSecretChanges(draft.baseline, draft.rows) : [];
  const save = async () => {
    setSaving(true);
    try {
      const deleteKeys = changes.flatMap(change => ('delete' in change ? [change.key] : []));
      const vars = changes.flatMap(change =>
        'delete' in change
          ? []
          : [
              {
                key: change.key,
                value: change.value,
                isSecret: true,
                networkSecret: {
                  allowedHosts: change.allowedHosts,
                  locations: change.locations,
                },
              },
            ]
      );
      await mutations.setVars.mutateAsync({
        profileId,
        organizationId,
        ...(deleteKeys.length > 0 ? { deleteKeys } : {}),
        vars,
      });
      setDraft(null);
      toast.success('Network secrets saved');
    } catch (error) {
      toast.error(
        error instanceof Error && error.message ? error.message : 'Could not save network secrets'
      );
    } finally {
      setSaving(false);
    }
  };
  return (
    <fieldset disabled={saving} className="space-y-3 border-t pt-4">
      <h3 className="text-xs font-medium">Network secrets</h3>
      <NetworkSecretsEditor
        source="profile"
        value={draft?.rows ?? saved}
        onChange={rows => setDraft(current => ({ baseline: current?.baseline ?? saved, rows }))}
        form={form}
        onFormChange={setForm}
        readOnly={readOnly}
      />
      {!readOnly && changes.length > 0 && (
        <Button
          type="button"
          size="sm"
          disabled={saving || hasPendingNetworkSecret(form)}
          onClick={() => void save()}
        >
          {saving ? 'Saving…' : 'Save network secrets'}
        </Button>
      )}
    </fieldset>
  );
}
