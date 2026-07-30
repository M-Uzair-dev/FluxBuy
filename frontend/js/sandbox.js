// The two provisioning calls. Both are idempotent-ish: the buyer pool is reused
// across runs, and every drop is a brand-new product so each run starts clean.

import { api } from './api.js';

export async function armPool(count) {
  const data = await api.post('/sandbox/buyers', { count });
  return data.buyers;
}

export async function createDrop({ stock, armSeconds }) {
  return api.post('/sandbox/drop', { stock, armSeconds });
}
