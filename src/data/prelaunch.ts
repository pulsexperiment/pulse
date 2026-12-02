/**
 * Before $PULSE exists there is nothing to show yet, so the page shows exactly
 * that: no trades, no pulses, no burns, and the first pulse at launch. No
 * made-up numbers. main.ts reloads into live data once the engine has the token.
 */
import type { Listener, Source } from '../types';
import { emptyState } from './state';

export function createPrelaunch(): Source {
  const state = emptyState(false);
  state.prelaunch = true;
  const listeners: Listener[] = [];
  return {
    state,
    subscribe(listener) {
      listeners.push(listener);
    },
    start() {
      state.ready = true;
      listeners.forEach((listener) => listener(state, {}));
    },
  };
}
