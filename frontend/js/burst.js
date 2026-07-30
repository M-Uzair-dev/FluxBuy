// Owns per-buyer dot state and the actual order requests.
//
// Two sources write dot state and they race each other: this module's own fetch
// responses, and the snapshot poll. A fast order can appear as PAID in a snapshot
// before its own HTTP response has been read, so all writes go through
// `advance()`, which refuses to move a dot backwards.

import { api, ApiError } from './api.js';
import {
  BURST_CONCURRENCY,
  RATE_WINDOW_MS,
  STATE_RANK,
  laneForOrder,
} from './config.js';

const CARD = {
  cardNumber: '4242424242424242',
  // Deliberately far in the future. PaymentService auto-fails an expired card,
  // which would replace its 20% random failure rate with a 100% one and make the
  // Paid lane permanently empty.
  expireDate: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString(),
};

/**
 * crypto.randomUUID exists only in secure contexts, so it's missing when the
 * dashboard is served from a LAN IP over plain HTTP. Uniqueness per run is all
 * that's needed here, not cryptographic quality.
 */
function newIdempotencyKey() {
  if (globalThis.crypto?.randomUUID) return crypto.randomUUID();
  return `sbx-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 11)}`;
}

function canAdvance(from, to) {
  if (STATE_RANK[to] > STATE_RANK[from]) return true;
  // The fetch response cannot distinguish a cleanup sweep from a provider
  // decline — only the snapshot's paymentStatus can — so allow that one
  // correction in place.
  if (from === 'declined' && to === 'swept') return true;
  return false;
}

export function createRun({
  buyers,
  drop,
  quantity = 1,
  concurrency = BURST_CONCURRENCY,
  onDot,
  onLog,
}) {
  /** @type {Map<string, object>} */
  const dots = new Map();
  /** @type {Map<string, object>} */
  const byOrderId = new Map();

  const latencies = [];
  let resolutionTimes = [];
  let firedCount = 0;

  for (const [index, buyer] of buyers.entries()) {
    const dot = {
      id: `b${index}`,
      label: `#${index + 1}`,
      token: buyer.accessToken,
      userId: buyer.userId,
      idempotencyKey: newIdempotencyKey(),
      orderId: null,
      state: 'fired',
      external: false,
      reason: null,
      message: null,
    };
    dots.set(dot.id, dot);
  }

  function advance(dot, next) {
    if (!canAdvance(dot.state, next)) return false;
    const previous = dot.state;
    dot.state = next;
    onDot(dot, previous);
    return true;
  }

  function recordResolution(ms) {
    latencies.push(ms);
    resolutionTimes.push(performance.now());
  }

  async function sendOne(dot) {
    advance(dot, 'inflight');
    const startedAt = performance.now();
    try {
      const order = await api.post(
        '/order/',
        {
          productId: drop.productId,
          quantity,
          cardDetails: CARD,
          idempotencyKey: dot.idempotencyKey,
        },
        dot.token,
      );
      recordResolution(performance.now() - startedAt);

      if (order?.id) {
        dot.orderId = order.id;
        byOrderId.set(order.id, dot);
      }
      advance(dot, laneForOrder(order?.status, undefined));
      return order;
    } catch (error) {
      recordResolution(performance.now() - startedAt);
      dot.reason = error instanceof ApiError ? error.kind : 'error';
      dot.message = error.message;
      advance(dot, 'rejected');
      if (dot.reason === 'ratelimited') {
        onLog('429 — rate limiting is on; /sandbox needs a limit override', 'bad');
      } else if (dot.reason === 'notdropped') {
        onLog(`${dot.label} fired before the drop opened`, 'warn');
      } else if (dot.reason !== 'soldout') {
        onLog(`${dot.label} failed: ${error.message}`, 'bad');
      }
      return null;
    }
  }

  /**
   * Drains the buyer queue through a fixed number of workers.
   *
   * Deliberately NOT `Promise.allSettled(all.map(send))`. That enqueues every
   * request into the browser's per-origin pool ahead of the snapshot poll, which
   * then starves for the whole burst and freezes every server-driven lane
   * transition. Keeping `concurrency` below the browser's limit leaves a slot for
   * the poll, so the pipeline stays live throughout. See BURST_CONCURRENCY.
   */
  async function fireAll(concurrencyOverride) {
    const startedAt = performance.now();
    firedCount = dots.size;

    const limit = concurrencyOverride ?? concurrency;
    const pending = [...dots.values()];
    let next = 0;
    // Safe without a lock: JS is single-threaded and there is no await between
    // reading and incrementing, so no two workers can claim the same buyer.
    const worker = async () => {
      while (next < pending.length) {
        await sendOne(pending[next++]);
      }
    };

    const workers = Math.max(1, Math.min(limit, pending.length));
    await Promise.all(Array.from({ length: workers }, () => worker()));
    return { elapsedMs: performance.now() - startedAt, workers };
  }

  /**
   * Re-sends one buyer's request with the same idempotency key. The backend
   * should hand back the original order rather than reserve a second unit.
   */
  async function replayDuplicate() {
    const original = [...dots.values()].find((dot) => dot.orderId);
    if (!original) {
      onLog('Nothing to replay yet — no order has been created', 'warn');
      return;
    }
    try {
      const order = await api.post(
        '/order/',
        {
          productId: drop.productId,
          quantity,
          cardDetails: CARD,
          idempotencyKey: original.idempotencyKey,
        },
        original.token,
      );
      const same = order?.id === original.orderId;
      onLog(
        same
          ? `Replay of ${original.label} returned the same order ${original.orderId.slice(0, 8)} — idempotency held`
          : `Replay of ${original.label} produced a DIFFERENT order ${String(order?.id).slice(0, 8)} — idempotency broken`,
        same ? 'good' : 'bad',
      );
    } catch (error) {
      // A replay landing inside the 2s lock window is expected: placeOrder polls
      // for the in-flight result and gives up with this exact message.
      onLog(`Replay rejected: ${error.message}`, 'warn');
    }
  }

  /** Applies the server-authoritative half of the state. */
  function applyChanged(changed) {
    const transitions = [];
    for (const row of changed) {
      let dot = byOrderId.get(row.id);

      if (!dot) {
        // An order this dashboard did not fire — traffic from a load-test script.
        // Render it hollow so the two sources stay distinguishable.
        dot = {
          id: `x${row.id}`,
          label: `ext ${row.id.slice(0, 6)}`,
          token: null,
          userId: null,
          idempotencyKey: null,
          orderId: row.id,
          state: 'fired',
          external: true,
          reason: null,
          message: null,
        };
        dots.set(dot.id, dot);
        byOrderId.set(row.id, dot);
        onDot(dot, null);
      }

      const target = laneForOrder(row.status, row.paymentStatus);
      const previous = dot.state;
      if (advance(dot, target)) {
        transitions.push({ dot, from: previous, to: target });
      }
    }
    return transitions;
  }

  function stats() {
    const cutoff = performance.now() - RATE_WINDOW_MS;
    resolutionTimes = resolutionTimes.filter((time) => time >= cutoff);
    const sorted = [...latencies].sort((a, b) => a - b);
    const at = (fraction) =>
      sorted.length
        ? Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))])
        : null;

    return {
      fired: firedCount,
      resolvedPerSecond: Math.round(
        (resolutionTimes.length / RATE_WINDOW_MS) * 1000,
      ),
      p50: at(0.5),
      p95: at(0.95),
      resolved: latencies.length,
    };
  }

  function counts() {
    const tally = {};
    for (const dot of dots.values()) {
      tally[dot.state] = (tally[dot.state] ?? 0) + 1;
    }
    return tally;
  }

  return {
    dots,
    fireAll,
    replayDuplicate,
    applyChanged,
    stats,
    counts,
    size: dots.size,
  };
}
