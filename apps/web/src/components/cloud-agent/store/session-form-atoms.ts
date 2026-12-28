'use client';

import { atom } from 'jotai';

export const selectedProfileIdAtom = atom<string | null>(null);

export const resetSessionFormAtom = atom(null, (_get, set) => {
  set(selectedProfileIdAtom, null);
});
