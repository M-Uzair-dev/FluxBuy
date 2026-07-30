// Static configuration and the lane model. The lane list is the single source of
// truth for both rendering and dot state names.

export const DEFAULT_API_BASE = 'http://localhost:5000';
export const API_BASE_STORAGE_KEY = 'fluxbuy.sandbox.apiBase';

export const POLL_INTERVAL_MS = 1000;
export const POLL_BACKOFF_START_MS = 2000;
export const POLL_BACKOFF_MAX_MS = 15000;

/** Rolling window used for the resolved/s figure. */
export const RATE_WINDOW_MS = 3000;

/** Request timeout for a single order. Generous: placeOrder can poll up to ~5s. */
export const ORDER_TIMEOUT_MS = 30000;

/**
 * How many order requests the burst keeps in flight at once.
 *
 * This MUST stay below the browser's per-origin connection limit (6 for
 * HTTP/1.1). Firing all N at once enqueues N requests ahead of the snapshot
 * poll, which then cannot get a connection until the burst drains — measured at
 * 3000ms for a poll issued 100ms into a 400-request burst, versus 9ms idle. The
 * visible symptom is the pipeline freezing after `Reserved` and then resolving
 * all at once, because every server-driven transition arrives via that poll.
 *
 * Capping it here costs almost nothing: the browser was already serialising the
 * burst to 6, so this trades one connection slot for a continuously live
 * pipeline. Real concurrency needs HTTP/2, not a bigger number here.
 */
export const BURST_CONCURRENCY = 5;

export const FLOW_LANES = [
  {
    id: 'fired',
    name: 'Fired',
    sub: 'queued in browser',
    color: 'var(--fired)',
  },
  {
    id: 'inflight',
    name: 'In flight',
    sub: 'lock + Lua reserve happen in here',
    color: 'var(--inflight)',
  },
  {
    id: 'reserved',
    name: 'Reserved',
    sub: 'PENDING · payment job queued',
    color: 'var(--reserved)',
  },
  {
    id: 'charging',
    name: 'Charging',
    sub: 'PROCESSING · a worker won the claim',
    color: 'var(--charging)',
  },
];

export const TERMINAL_LANES = [
  { id: 'paid', name: 'Paid', sub: 'PAID', color: 'var(--paid)' },
  {
    id: 'declined',
    name: 'Declined',
    sub: 'FAILED · provider said no',
    color: 'var(--declined)',
  },
  {
    id: 'swept',
    name: 'Swept by cleanup',
    sub: 'FAILED · no Payment row',
    color: 'var(--swept)',
  },
  {
    id: 'rejected',
    name: 'Rejected at door',
    sub: 'sold out / 429 / error',
    color: 'var(--rejected)',
  },
];

export const ALL_LANES = [...FLOW_LANES, ...TERMINAL_LANES];

/**
 * A dot may only ever move forward. The fetch response and the snapshot poll race
 * each other — a fast order can be PAID in the snapshot before its own HTTP
 * response has even been read — so without a rank the late response would drag
 * the dot backwards to `reserved`.
 */
export const STATE_RANK = {
  fired: 0,
  inflight: 1,
  reserved: 2,
  charging: 3,
  paid: 4,
  declined: 4,
  swept: 4,
  rejected: 4,
};

/** Maps the backend's order status to a lane id. */
export function laneForOrder(status, paymentStatus) {
  switch (status) {
    case 'PENDING':
      return 'reserved';
    case 'PROCESSING':
      return 'charging';
    case 'PAID':
      return 'paid';
    case 'FAILED':
      // No Payment row means CleanupWorker swept this order while its payment
      // job was still queued, rather than the provider declining the card.
      return paymentStatus === null ? 'swept' : 'declined';
    default:
      return 'reserved';
  }
}

/** Shrink dots as the buyer count grows so a big run still fits its lanes. */
export function dotSizeFor(count) {
  if (count <= 120) return 12;
  if (count <= 300) return 10;
  if (count <= 600) return 8;
  if (count <= 1000) return 6;
  return 5;
}
