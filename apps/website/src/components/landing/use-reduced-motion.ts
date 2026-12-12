import { useSyncExternalStore } from 'react';

// Whether the visitor asked for reduced motion (follows changes live; false
// while rendering on the server).
const REDUCED = '(prefers-reduced-motion: reduce)';
const subscribe = (cb: () => void) => {
  const q = window.matchMedia(REDUCED);
  q.addEventListener('change', cb);
  return () => q.removeEventListener('change', cb);
};
export const useReducedMotion = () =>
  useSyncExternalStore(
    subscribe,
    () => window.matchMedia(REDUCED).matches,
    () => false,
  );
