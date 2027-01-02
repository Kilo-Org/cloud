import { toast } from 'sonner-native';
import { toast as aliasedToast } from 'sonner-native';
import * as sonner from 'sonner-native';
import { toast as otherToast } from 'other-toast-module';
import { announcingToast } from '@/lib/a11y/announcing-toast';

toast.info('info');
toast.loading('loading');
toast.promise(Promise.resolve(), {});
toast.custom(() => null);
toast('message');
toast?.('message');
toast.dismiss();
aliasedToast.info('info');
sonner.toast.info('info');
sonner.dismiss();
announcingToast.success('saved');
announcingToast.error('failed');
announcingToast.warning('careful');
announcingToast.info('not consequential');
otherToast.error('failed');

export function shadowed() {
  const toast = {
    success: (_message: string) => undefined,
    error: (_message: string) => undefined,
    warning: (_message: string) => undefined,
  };
  toast.success('local');
  toast.error('local');
  toast['warning']('local');
}

export function parameterShadow(toast: { error: (message: string) => void }) {
  toast.error('parameter');
}

export function localNamespace() {
  const anotherToast = { success: (_message: string) => undefined };
  anotherToast.success('local');
}

const announcingLocal = { error: (_message: string) => undefined };
announcingLocal.error('local');
