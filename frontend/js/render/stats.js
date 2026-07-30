// Hero panels: the tweened stock counter, the conservation assertion, and the
// metric tiles.

const TWEEN_MS = 340;

/** Queue depth at which the backpressure glow saturates. */
const QUEUE_PRESSURE_FULL = 60;

export function createStatsRenderer() {
  const el = {
    stockValue: document.getElementById('stock-value'),
    stockBar: document.querySelector('.stock-bar'),
    stockBarFill: document.getElementById('stock-bar-fill'),
    stockSub: document.getElementById('stock-sub'),
    assertPanel: document.getElementById('assert-panel'),
    assertValue: document.getElementById('assert-value'),
    assertDetail: document.getElementById('assert-detail'),
    fired: document.getElementById('m-fired'),
    rps: document.getElementById('m-rps'),
    p50: document.getElementById('m-p50'),
    p95: document.getElementById('m-p95'),
    queue: document.getElementById('m-queue'),
    oversold: document.getElementById('m-oversold'),
  };

  // Stable child nodes, so the per-frame tween only rewrites a text node and
  // never has to rebuild (and lose) the "/ baseline" suffix.
  const stockNumber = document.createTextNode('—');
  const stockSuffix = document.createElement('span');
  stockSuffix.className = 'of';
  el.stockValue.replaceChildren(stockNumber, stockSuffix);

  let baseline = null;
  let displayed = null;
  let tweenHandle = null;

  function paintStock(value) {
    stockNumber.nodeValue = value === null ? '—' : String(value);
    stockSuffix.textContent = baseline === null ? '' : ` / ${baseline}`;

    if (value === null) {
      // No readable stock: empty the bar rather than leaving a stale full one,
      // which would read as "stock is fine" while the number shows a dash.
      el.stockBarFill.style.transform = 'scaleX(0)';
      el.stockBar.classList.remove('is-low', 'is-empty');
      return;
    }

    if (baseline !== null && baseline > 0) {
      const fraction = Math.max(0, Math.min(1, value / baseline));
      el.stockBarFill.style.transform = `scaleX(${fraction})`;
      el.stockBar.classList.toggle('is-low', fraction > 0 && fraction <= 0.25);
      el.stockBar.classList.toggle('is-empty', fraction === 0);
    }
  }

  function tweenStock(target) {
    if (displayed === null) {
      displayed = target;
      paintStock(target);
      return;
    }
    if (displayed === target) {
      paintStock(target);
      return;
    }

    const from = displayed;
    const startedAt = performance.now();
    if (tweenHandle !== null) cancelAnimationFrame(tweenHandle);

    const step = (now) => {
      const progress = Math.min(1, (now - startedAt) / TWEEN_MS);
      const eased = 1 - Math.pow(1 - progress, 3);
      paintStock(Math.round(from + (target - from) * eased));
      if (progress < 1) {
        tweenHandle = requestAnimationFrame(step);
      } else {
        tweenHandle = null;
        displayed = target;
      }
    };
    tweenHandle = requestAnimationFrame(step);
  }

  return {
    /**
     * Sets the conservation baseline: the drop's declared stock when this
     * dashboard created it. In script mode it stays null and the first observed
     * snapshot becomes the baseline instead.
     */
    setBaseline(value) {
      baseline = value;
      displayed = null;
      paintStock(value);
    },

    renderSnapshot(snapshot) {
      const { stock, accounting, counts, units, queue, product } = snapshot;

      // Script mode: adopt the first reading, then assert it never drifts.
      if (baseline === null && accounting.conserved !== null) {
        baseline = accounting.conserved;
      }

      if (stock === null) {
        if (tweenHandle !== null) {
          cancelAnimationFrame(tweenHandle);
          tweenHandle = null;
        }
        displayed = null;
        paintStock(null);
        // Two very different causes, so don't blame the TTL for an outage.
        el.stockSub.textContent =
          snapshot.redisAvailable === false
            ? 'Redis is unreachable — stock cannot be read'
            : 'Redis stock key has lapsed (120s TTL) — the next order repopulates it';
      } else {
        tweenStock(stock);
        el.stockSub.textContent =
          `Postgres projection: ${product.projectedQuantity}` +
          (product.projectedQuantity === stock ? ' (in sync)' : ' (lagging)');
      }

      if (accounting.conserved === null || baseline === null) {
        el.assertPanel.classList.remove('is-ok', 'is-bad');
        el.assertValue.textContent = 'suspended';
        el.assertDetail.textContent =
          snapshot.redisAvailable === false
            ? 'Redis unreachable — cannot evaluate'
            : 'Needs a live Redis stock key to evaluate';
      } else {
        const drift = accounting.conserved - baseline;
        const ok = drift === 0;
        el.assertPanel.classList.toggle('is-ok', ok);
        el.assertPanel.classList.toggle('is-bad', !ok);
        el.assertValue.textContent = `${stock} + ${accounting.heldUnits} = ${accounting.conserved} ${ok ? '✓' : '✗'}`;
        el.assertDetail.textContent = ok
          ? `Redis stock + reserved units holds at ${baseline}`
          : `Drifted ${drift > 0 ? '+' : ''}${drift} from ${baseline}`;
      }

      // The direct oversell claim: units reserved or sold must never exceed the
      // stock that actually existed.
      const oversold =
        baseline === null ? 0 : Math.max(0, accounting.heldUnits - baseline);
      el.oversold.textContent = String(oversold);
      el.oversold.classList.toggle('is-bad', oversold > 0);

      el.queue.textContent = String(queue.waiting + queue.active);

      return {
        queuePressure: Math.min(
          1,
          (queue.waiting + counts.PROCESSING) / QUEUE_PRESSURE_FULL,
        ),
        units,
      };
    },

    renderRunStats(stats) {
      el.fired.textContent = String(stats.fired);
      el.rps.textContent = String(stats.resolvedPerSecond);
      el.p50.textContent = stats.p50 === null ? '—' : `${stats.p50}ms`;
      el.p95.textContent = stats.p95 === null ? '—' : `${stats.p95}ms`;
    },
  };
}
