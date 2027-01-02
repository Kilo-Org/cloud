import { toast } from 'sonner-native';
import { toast as aliasedToast } from 'sonner-native';
import * as sonner from 'sonner-native';

toast.success('saved'); // reported
toast.error('failed'); // reported
toast.warning('careful'); // reported
toast['success']('saved'); // reported
toast?.error('failed'); // reported
toast[`warning`]('careful'); // reported
aliasedToast.error('failed'); // reported
sonner.toast.success('saved'); // reported
