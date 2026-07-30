// Polls /sandbox/snapshot and advances the cursor. Backs off on failure rather
// than hammering a server that's already unhappy.

import { api } from './api.js';
import {
  POLL_BACKOFF_MAX_MS,
  POLL_BACKOFF_START_MS,
  POLL_INTERVAL_MS,
} from './config.js';

export function createPoller({ productId, onSnapshot, onError, onRecover }) {
  let cursor = null;
  let timer = null;
  let backoff = null;
  let stopped = false;
  let failing = false;

  function schedule(delay) {
    if (stopped) return;
    timer = setTimeout(tick, delay);
  }

  async function tick() {
    if (stopped) return;
    const params = new URLSearchParams({ productId });
    // Omitted on the first call, which returns every order for the product.
    if (cursor) params.set('since', cursor);

    try {
      const snapshot = await api.get(`/sandbox/snapshot?${params.toString()}`);
      // serverTime is the server's own pre-query clock reading, so advancing the
      // cursor to it can never skip a row that changed mid-query.
      cursor = snapshot.serverTime;
      backoff = null;
      if (failing) {
        failing = false;
        onRecover?.();
      }
      onSnapshot(snapshot);
      schedule(POLL_INTERVAL_MS);
    } catch (error) {
      failing = true;
      onError?.(error);
      backoff = Math.min(
        backoff ? backoff * 2 : POLL_BACKOFF_START_MS,
        POLL_BACKOFF_MAX_MS,
      );
      schedule(backoff);
    }
  }

  return {
    start() {
      stopped = false;
      void tick();
    },
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}
