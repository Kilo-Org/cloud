'use client';

import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { isPeerSignOutNotice } from '@/lib/auth/browser-sign-out';
import { Button } from '@/components/ui/button';
import { NetworkSecretsEditor } from '@/components/cloud-agent-next/NetworkSecretsEditor';
import {
  buildNetworkSecretChanges,
  draftAfterFailedSave,
  emptyNetworkSecretForm,
  hasPendingNetworkSecret,
  networkSecretSaveFailureMessage,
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

type NetworkSecretMutations = Pick<ProfileMutations, 'saveNetworkSecrets'>;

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
  const [peerSignedOut, setPeerSignedOut] = useState(false);
  const peerSignedOutRef = useRef(false);
  const [form, setForm] = useState(emptyNetworkSecretForm);
  const changes = draft ? buildNetworkSecretChanges(draft.baseline, draft.rows) : [];
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.storageArea && event.storageArea !== window.localStorage) return;
      if (!isPeerSignOutNotice(event.key, event.newValue)) return;
      peerSignedOutRef.current = true;
      setPeerSignedOut(true);
      setDraft(null);
      setForm(emptyNetworkSecretForm);
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);
  const save = async () => {
    if (peerSignedOutRef.current) return;
    setSaving(true);
    try {
      const { failures } = await mutations.saveNetworkSecrets.mutateAsync({
        profileId,
        organizationId,
        changes,
      });
      if (failures.length === 0) {
        setDraft(null);
        toast.success('Network secrets saved');
      } else {
        const failedKeys = new Set(failures.map(failure => failure.key));
        const deletedKeys = new Set(
          changes.flatMap(change =>
            'delete' in change && !failedKeys.has(change.key) ? [change.key] : []
          )
        );
        setDraft(
          current =>
            current && {
              baseline: current.baseline.filter(row => !deletedKeys.has(row.key)),
              rows: draftAfterFailedSave(current.rows, failures),
            }
        );
        toast.error(networkSecretSaveFailureMessage(failures, changes.length));
      }
    } catch (error) {
      toast.error(
        error instanceof Error && error.message
          ? error.message
          : 'Failed to save network secrets. Your changes were not applied.'
      );
    } finally {
      setSaving(false);
    }
  };
  return (
    <fieldset disabled={saving || peerSignedOut} className="space-y-3 border-t pt-4">
      <h3 className="text-xs font-medium">Network secrets</h3>
      <NetworkSecretsEditor
        source="profile"
        value={peerSignedOut ? [] : (draft?.rows ?? saved)}
        onChange={rows => setDraft(current => ({ baseline: current?.baseline ?? saved, rows }))}
        form={form}
        onFormChange={setForm}
        readOnly={readOnly || peerSignedOut}
      />
      {!readOnly && !peerSignedOut && changes.length > 0 && (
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
