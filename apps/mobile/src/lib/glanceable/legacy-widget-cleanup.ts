import { requireOptionalNativeModule } from 'expo';
import { type HomeWidgetRefreshModule } from '../../../modules/home-widget-refresh/bridge';

export async function detachLegacyWidgetCredential(): Promise<void> {
  const widget = requireOptionalNativeModule<HomeWidgetRefreshModule>('HomeWidgetRefresh');
  if (widget !== null) {
    await widget.clear(widget.getOperationEpoch() + 1);
  }
}
