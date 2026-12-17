export interface AgentFooterControlDisplay {
  readonly modeDescription: 'Arbitrary webpage control' | 'Read only';
  readonly modeIcon: 'alert' | 'shield';
  readonly modeIconTone: 'danger' | 'safe';
  readonly modeLabel: 'Danger' | 'Safe';
}

export const defaultMode = 'safe';

export const getFooterControlDisplay = ({
  mode,
}: {
  readonly mode: 'dangerous' | 'safe';
}): AgentFooterControlDisplay => ({
  modeDescription: mode === 'safe' ? 'Read only' : 'Arbitrary webpage control',
  modeIcon: mode === 'safe' ? 'shield' : 'alert',
  modeIconTone: mode === 'safe' ? 'safe' : 'danger',
  modeLabel: mode === 'safe' ? 'Safe' : 'Danger',
});
