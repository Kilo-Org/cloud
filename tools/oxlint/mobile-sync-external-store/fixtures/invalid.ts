import { useSyncExternalStore } from 'react';
import React from 'react';

type Subscribe = (listener: () => void) => () => void;

declare const onChange: Subscribe;
declare const get: () => boolean;
declare const ReactWithType: typeof React;

export const directArrow = useSyncExternalStore(listener => onChange(listener), get); // reported

export const directFunction = useSyncExternalStore(
  /* reported */ function subscribe(listener) {
    return onChange(listener);
  },
  get
);

export const reactMember = React.useSyncExternalStore(
  listener => onChange(listener), // reported
  get
);

export const computedMember = React['useSyncExternalStore'](
  listener => onChange(listener), // reported
  get
);

export const computedNamed = ReactWithType['useSyncExternalStore'](
  listener => onChange(listener), // reported
  get
);

export const cast = useSyncExternalStore(
  (listener => onChange(listener)) as Subscribe, // reported
  get
);

export const satisfies = useSyncExternalStore(
  (listener => onChange(listener)) satisfies Subscribe, // reported
  get
);

export const nonNull = useSyncExternalStore(
  (listener => onChange(listener))!, // reported
  get
);
