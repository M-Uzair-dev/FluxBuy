// Wiring and run lifecycle.

import { api, ping, getApiBase, setApiBase, loadApiBase } from './api.js';
import { armPool, createDrop } from './sandbox.js';
import { createRun } from './burst.js';
import { createPoller } from './snapshot.js';
import { createLaneRenderer } from './render/lanes.js';
import { createStatsRenderer } from './render/stats.js';
import { createLogRenderer } from './render/log.js';
import { BURST_CONCURRENCY } from './config.js';

const el = {
  apiBase: document.getElementById('api-base'),
  conn: document.getElementById('conn'),
  banner: document.getElementById('banner'),

  buyerCount: document.getElementById('buyer-count'),
  armPool: document.getElementById('arm-pool'),
  poolStatus: document.getElementById('pool-status'),

  dropStock: document.getElementById('drop-stock'),
  dropArm: document.getElementById('drop-arm'),
  createDrop: document.getElementById('create-drop'),
  observeId: document.getElementById('observe-id'),
  observe: document.getElementById('observe'),
  dropStatus: document.getElementById('drop-status'),

  burstConcurrency: document.getElementById('burst-concurrency'),
  fire: document.getElementById('fire'),
  replay: document.getElementById('replay'),
  fireStatus: document.getElementById('fire-status'),

  flowLanes: document.getElementById('flow-lanes'),
  terminalLanes: document.getElementById('terminal-lanes'),
  clearLog: document.getElementById('clear-log'),
};

const log = createLogRenderer();
const stats = createStatsRenderer();
const lanes = createLaneRenderer({
  flowRoot: el.flowLanes,
  terminalRoot: el.terminalLanes,
});

let buyers = null;
let drop = null;
let run = null;
let poller = null;
let countdownTimer = null;
let statsTimer = null;
let sweepCount = 0;
let hasFired = false;
let dropIsOpen = false;

// ── Status helpers ────────────────────────────────────────────────────────────

function setStatus(node, message, kind = '') {
  node.textContent = message;
  node.classList.remove('is-ok', 'is-warn', 'is-bad');
  if (kind) node.classList.add(`is-${kind}`);
}

function setConnection(state, message) {
  el.conn.textContent = message;
  el.conn.className = `pill pill-${state}`;
}

function showBanner(html) {
  el.banner.innerHTML = html;
  el.banner.hidden = false;
}

function hideBanner() {
  el.banner.hidden = true;
}

function updateFireState() {
  const ready = Boolean(run && buyers?.length && dropIsOpen && !hasFired);
  el.fire.disabled = !ready;
  el.fire.classList.toggle('is-armed', ready);
  el.replay.disabled = !hasFired;

  if (!buyers?.length) {
    setStatus(el.fireStatus, 'Arm a buyer pool first');
  } else if (!drop) {
    setStatus(el.fireStatus, 'Create or observe a drop');
  } else if (!dropIsOpen) {
    setStatus(el.fireStatus, 'Waiting for the drop to open…', 'warn');
  } else if (!hasFired) {
    setStatus(
      el.fireStatus,
      `${buyers.length} buyers ready — ${el.burstConcurrency.value} in flight at a time (browser allows 6 per origin)`,
      'ok',
    );
  }
}

// ── Run lifecycle ─────────────────────────────────────────────────────────────

function primeRun() {
  sweepCount = 0;
  hasFired = false;

  run = createRun({
    buyers: buyers ?? [],
    drop,
    onDot: (dot, previous) => {
      if (previous === null) {
        lanes.place(dot);
      } else {
        lanes.move(dot, previous);
      }
      if (dot.state === 'swept' && previous !== 'swept') {
        sweepCount += 1;
        // These are the race fingerprint. Log the first few and then every 25th,
        // so a run with a hundred sweeps doesn't bury everything else.
        if (sweepCount <= 5 || sweepCount % 25 === 0) {
          log.add(
            `CleanupWorker swept ${dot.label} — FAILED with no Payment row (${sweepCount} so far)`,
            'sweep',
          );
        }
      }
    },
    onLog: (message, kind) => log.add(message, kind),
  });

  lanes.reset(Math.max(buyers?.length ?? 0, 1));
  for (const dot of run.dots.values()) lanes.place(dot);
}

function startPolling(productId) {
  poller?.stop();
  poller = createPoller({
    productId,
    onSnapshot: handleSnapshot,
    onError: (error) => {
      setConnection('bad', 'poll failed');
      if (error.kind === 'network') {
        showBanner(
          'Cannot reach the API. Check the server is running, that ' +
            '<code>SANDBOX_ENABLED=true</code> is set, and that CORS allows this origin.',
        );
      } else if (error.kind === 'notfound') {
        showBanner(
          'Snapshot returned 404 — either the product does not exist, or ' +
            '<code>/sandbox/*</code> is not registered (set <code>SANDBOX_ENABLED=true</code> and restart).',
        );
      } else if (error.kind === 'ratelimited') {
        showBanner(
          'Snapshot got a 429. RateLimitGuard is active and needs a generous ' +
            '<code>@RateLimit</code> override on <code>SandboxController</code>.',
        );
      } else {
        showBanner(`Snapshot failed: ${error.message}`);
      }
    },
    onRecover: () => {
      hideBanner();
      setConnection('ok', 'connected');
      log.add('Snapshot polling recovered', 'good');
    },
  });
  poller.start();

  if (statsTimer) clearInterval(statsTimer);
  statsTimer = setInterval(() => {
    if (run) stats.renderRunStats(run.stats());
  }, 500);
}

function handleSnapshot(snapshot) {
  setConnection('ok', 'connected');

  if (snapshot.redisAvailable === false) {
    showBanner(
      'The API is up but <b>Redis is unreachable</b>. Stock, the payment queue, ' +
        'and the conservation check all need it — orders will fail until it is back.',
    );
  }

  const { queuePressure } = stats.renderSnapshot(snapshot);
  lanes.setPressure('charging', queuePressure);
  lanes.setPressure('reserved', queuePressure * 0.55);

  if (run) run.applyChanged(snapshot.changed);

  if (snapshot.truncated) {
    log.add('Snapshot hit its 5000-order ceiling for this tick', 'warn');
  }

  if (!dropIsOpen && snapshot.product.hasDropped) {
    dropIsOpen = true;
    updateFireState();
  }
}

function startCountdown(dropTimeIso) {
  if (countdownTimer) clearInterval(countdownTimer);
  const dropAt = new Date(dropTimeIso).getTime();

  const tick = () => {
    const remainingMs = dropAt - Date.now();
    if (remainingMs <= 0) {
      clearInterval(countdownTimer);
      countdownTimer = null;
      dropIsOpen = true;
      setStatus(
        el.dropStatus,
        `Drop is OPEN · ${drop.productId.slice(0, 8)} · stock ${drop.stock}`,
        'ok',
      );
      log.add('Drop is open — fire away', 'good');
      updateFireState();
      return;
    }
    setStatus(
      el.dropStatus,
      `Opens in ${(remainingMs / 1000).toFixed(1)}s · stock ${drop.stock}`,
      'warn',
    );
  };

  tick();
  countdownTimer = setInterval(tick, 100);
}

// ── Control handlers ──────────────────────────────────────────────────────────

async function handleArmPool() {
  const count = Number(el.buyerCount.value);
  if (!Number.isInteger(count) || count < 1) {
    setStatus(el.poolStatus, 'Enter a whole number of buyers', 'bad');
    return;
  }

  el.armPool.disabled = true;
  setStatus(el.poolStatus, `Provisioning ${count} buyers…`, 'warn');
  try {
    buyers = await armPool(count);
    setStatus(el.poolStatus, `${buyers.length} buyers armed`, 'ok');
    log.add(`Armed ${buyers.length} buyers (tokens valid 15m)`, 'good');
    hideBanner();
    if (drop) primeRun();
  } catch (error) {
    buyers = null;
    setStatus(el.poolStatus, error.message, 'bad');
    log.add(`Arming failed: ${error.message}`, 'bad');
    if (error.kind === 'network' || error.kind === 'notfound') {
      showBanner(
        'Could not provision buyers. Is the server up with ' +
          '<code>SANDBOX_ENABLED=true</code>?',
      );
    }
  } finally {
    el.armPool.disabled = false;
    updateFireState();
  }
}

async function handleCreateDrop() {
  const stock = Number(el.dropStock.value);
  const armSeconds = Number(el.dropArm.value);
  if (!Number.isInteger(stock) || stock < 1) {
    setStatus(el.dropStatus, 'Stock must be a whole number ≥ 1', 'bad');
    return;
  }

  el.createDrop.disabled = true;
  dropIsOpen = false;
  setStatus(el.dropStatus, 'Creating drop…', 'warn');
  try {
    drop = await createDrop({ stock, armSeconds });
    stats.setBaseline(drop.stock);
    primeRun();
    startCountdown(drop.dropTime);
    startPolling(drop.productId);
    log.add(
      `Drop created · product ${drop.productId} · stock ${drop.stock} · opens in ${drop.armSeconds}s`,
      'good',
    );
    hideBanner();
  } catch (error) {
    drop = null;
    setStatus(el.dropStatus, error.message, 'bad');
    log.add(`Drop creation failed: ${error.message}`, 'bad');
  } finally {
    el.createDrop.disabled = false;
    updateFireState();
  }
}

/**
 * Script mode: watch a product this dashboard did not create. Orders it never
 * fired show up as hollow dots, so the two traffic sources stay distinguishable.
 */
async function handleObserve() {
  const productId = el.observeId.value.trim();
  if (!productId) {
    setStatus(el.dropStatus, 'Paste a productId to observe', 'bad');
    return;
  }

  el.observe.disabled = true;
  try {
    const snapshot = await api.get(
      `/sandbox/snapshot?productId=${encodeURIComponent(productId)}`,
    );
    if (countdownTimer) {
      clearInterval(countdownTimer);
      countdownTimer = null;
    }
    drop = {
      productId,
      stock: snapshot.accounting.conserved ?? snapshot.product.projectedQuantity,
      dropTime: snapshot.product.dropTime,
      name: snapshot.product.name,
    };
    dropIsOpen = snapshot.product.hasDropped;
    // Baseline stays null so the renderer adopts the first observed reading —
    // the original stock is unknowable for a run already in progress.
    stats.setBaseline(null);
    primeRun();
    startPolling(productId);
    setStatus(
      el.dropStatus,
      `Observing ${snapshot.product.name} · ${productId.slice(0, 8)}`,
      'ok',
    );
    log.add(
      `Observing external product ${productId} — conservation baseline taken from the first snapshot`,
      'good',
    );
    hideBanner();
  } catch (error) {
    setStatus(el.dropStatus, error.message, 'bad');
    log.add(`Observe failed: ${error.message}`, 'bad');
  } finally {
    el.observe.disabled = false;
    updateFireState();
  }
}

async function handleFire() {
  if (!run) return;

  const requested = Number(el.burstConcurrency.value);
  const concurrency =
    Number.isInteger(requested) && requested > 0 ? requested : undefined;

  hasFired = true;
  updateFireState();
  setStatus(el.fireStatus, `Firing ${buyers.length} buyers…`, 'warn');
  log.add(
    `Firing ${buyers.length} buyers, ${concurrency ?? BURST_CONCURRENCY} in flight at a time`,
    'good',
  );
  if ((concurrency ?? BURST_CONCURRENCY) > 5) {
    log.add(
      'Concurrency above 5 can starve the snapshot poll — the pipeline may look frozen after Reserved',
      'warn',
    );
  }

  const { elapsedMs, workers } = await run.fireAll(concurrency);
  const counts = run.counts();
  setStatus(
    el.fireStatus,
    `All ${buyers.length} resolved in ${(elapsedMs / 1000).toFixed(2)}s · ${counts.rejected ?? 0} rejected at the door`,
    'ok',
  );
  log.add(
    `Burst complete in ${(elapsedMs / 1000).toFixed(2)}s at ${workers} in flight — payments continue in the background`,
    'good',
  );
  stats.renderRunStats(run.stats());
}

async function handleReplay() {
  if (!run) return;
  await run.replayDuplicate();
}

async function checkConnection() {
  setConnection('idle', 'checking…');
  try {
    await ping();
    setConnection('ok', 'connected');
    hideBanner();
  } catch (error) {
    setConnection('bad', 'unreachable');
    showBanner(
      `Cannot reach <code>${getApiBase()}</code>. ${error.message} ` +
        'If the server is running, this is usually CORS or a wrong API base.',
    );
  }
}

// ── Bootstrap ─────────────────────────────────────────────────────────────────

el.apiBase.value = loadApiBase();
el.apiBase.addEventListener('change', () => {
  setApiBase(el.apiBase.value.trim());
  el.apiBase.value = getApiBase();
  log.add(`API base set to ${getApiBase()}`);
  void checkConnection();
});

el.armPool.addEventListener('click', () => void handleArmPool());
el.createDrop.addEventListener('click', () => void handleCreateDrop());
el.observe.addEventListener('click', () => void handleObserve());
el.fire.addEventListener('click', () => void handleFire());
el.replay.addEventListener('click', () => void handleReplay());
el.clearLog.addEventListener('click', () => log.clear());

// ?productId=<id> jumps straight into observing an existing run.
const fromUrl = new URLSearchParams(location.search).get('productId');
if (fromUrl) {
  el.observeId.value = fromUrl;
}

// Tells the boot guard in index.html that the modules loaded and wired up. If
// this never runs, the guard surfaces a real explanation instead of an inert page.
window.__sandboxBooted = true;

updateFireState();
log.add('Sandbox ready');
void checkConnection().then(() => {
  if (fromUrl) void handleObserve();
});
