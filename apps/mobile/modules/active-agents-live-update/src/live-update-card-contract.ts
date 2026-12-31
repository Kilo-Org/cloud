// generated from live-update-card-contract.json; do not edit by hand.

/** One card's content and actions, as the JS bridge (`live-update.ts`) sends it. */
export type LiveUpdateCard = {
  title: string;
  text: string;
  textIsError: boolean;
  subText: string | null;
  compactText: string | null;
  openLabel: string;
  openUrl: string;
  approveLabel: string | null;
  approveSessionId: string | null;
  approvePermissionId: string | null;
  newAgentLabel: string | null;
  newAgentUrl: string;
};
