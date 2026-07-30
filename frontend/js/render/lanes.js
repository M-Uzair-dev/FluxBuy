// Lane and dot rendering.
//
// The whole reason this file exists as its own unit is the FLIP batching below.
// The naive version — measure, move, measure, for each dot in turn — forces a
// layout per dot, so a 1000-buyer run does 2000 synchronous layouts and janks
// badly. Here every read happens before every write, so a batch of any size
// costs exactly two layouts.
//
// Public surface is deliberately tiny (reset / place / move / flush / setPressure)
// so this can be swapped for a canvas renderer without touching anything else.

import { FLOW_LANES, TERMINAL_LANES, dotSizeFor } from '../config.js';

const MOVE_MS = 460;
const STAGGER_MS = 6;
const MAX_STAGGER_MS = 380;
const EASE = 'cubic-bezier(0.22, 0.72, 0.24, 1)';

export function createLaneRenderer({ flowRoot, terminalRoot }) {
  const lanes = new Map();
  const elements = new Map();
  const queue = [];
  let frameHandle = null;

  const reduceMotion = window.matchMedia(
    '(prefers-reduced-motion: reduce)',
  ).matches;

  function buildLanes(root, definitions) {
    root.style.setProperty('--lane-count', String(definitions.length));
    root.replaceChildren();
    for (const definition of definitions) {
      const lane = document.createElement('div');
      lane.className = 'lane';
      lane.dataset.lane = definition.id;

      const head = document.createElement('div');
      head.className = 'lane-head';

      const name = document.createElement('span');
      name.className = 'lane-name';
      const swatch = document.createElement('i');
      swatch.className = 'lane-swatch';
      swatch.style.background = definition.color;
      name.append(swatch, document.createTextNode(definition.name));

      const count = document.createElement('span');
      count.className = 'lane-count';
      count.textContent = '0';

      head.append(name, count);

      const sub = document.createElement('div');
      sub.className = 'lane-sub';
      sub.textContent = definition.sub;

      const dots = document.createElement('div');
      dots.className = 'lane-dots';

      lane.append(head, sub, dots);
      root.append(lane);

      lanes.set(definition.id, { lane, dots, count, size: 0 });
    }
  }

  buildLanes(flowRoot, FLOW_LANES);
  buildLanes(terminalRoot, TERMINAL_LANES);

  function updateCount(laneId) {
    const lane = lanes.get(laneId);
    if (!lane) return;
    const next = lane.dots.childElementCount;
    if (next === lane.size) return;
    lane.size = next;
    lane.count.textContent = String(next);
    lane.lane.classList.add('is-receiving');
    setTimeout(() => lane.lane.classList.remove('is-receiving'), 320);
  }

  function flush() {
    frameHandle = null;
    if (!queue.length) return;
    const moves = queue.splice(0, queue.length);
    const touched = new Set();

    // Sweeps play their own wipe animation, which would fight a FLIP transform.
    // They are the visual payoff of the whole dashboard, so the wipe wins.
    const flipped = [];
    for (const move of moves) {
      touched.add(move.to);
      touched.add(move.from);
      if (reduceMotion || move.to === 'swept') {
        move.el.dataset.state = move.to;
        lanes.get(move.to)?.dots.append(move.el);
      } else {
        flipped.push(move);
      }
    }

    if (flipped.length) {
      // ── read ──
      const firsts = flipped.map((move) => move.el.getBoundingClientRect());
      // ── mutate ──
      for (const move of flipped) {
        move.el.dataset.state = move.to;
        lanes.get(move.to)?.dots.append(move.el);
      }
      // ── read ──
      const lasts = flipped.map((move) => move.el.getBoundingClientRect());
      // ── write ──
      const animating = [];
      flipped.forEach((move, index) => {
        const dx = firsts[index].left - lasts[index].left;
        const dy = firsts[index].top - lasts[index].top;
        if (!dx && !dy) {
          move.el.style.transition = '';
          move.el.style.transform = '';
          return;
        }
        move.el.style.transition = 'none';
        move.el.style.transform = `translate(${dx}px, ${dy}px)`;
        animating.push(move.el);
      });

      if (animating.length) {
        requestAnimationFrame(() => {
          animating.forEach((el, index) => {
            const delay = Math.min(index * STAGGER_MS, MAX_STAGGER_MS);
            el.style.transition = `transform ${MOVE_MS}ms ${EASE} ${delay}ms`;
            el.style.transform = '';
          });
        });
      }
    }

    for (const laneId of touched) updateCount(laneId);
  }

  function requestFlush() {
    if (frameHandle !== null) return;
    frameHandle = requestAnimationFrame(flush);
  }

  return {
    /** Clears all dots and sizes them for the run about to start. */
    reset(expectedDots) {
      queue.length = 0;
      if (frameHandle !== null) {
        cancelAnimationFrame(frameHandle);
        frameHandle = null;
      }
      elements.clear();
      document.documentElement.style.setProperty(
        '--dot-size',
        `${dotSizeFor(expectedDots)}px`,
      );
      for (const [laneId, lane] of lanes) {
        lane.dots.replaceChildren();
        lane.size = 0;
        lane.count.textContent = '0';
        lane.lane.style.removeProperty('--pressure');
        lane.lane.removeAttribute('data-pressure');
        void laneId;
      }
    },

    /** Creates a dot in its current lane. No FLIP — it plays the enter animation. */
    place(dot) {
      if (elements.has(dot.id)) return;
      const el = document.createElement('span');
      el.className = dot.external ? 'dot is-external' : 'dot';
      el.dataset.state = dot.state;
      el.title = dot.label;
      elements.set(dot.id, el);
      lanes.get(dot.state)?.dots.append(el);
      updateCount(dot.state);
    },

    /** Queues a lane change. Flushed once per frame, batched. */
    move(dot, from) {
      const el = elements.get(dot.id);
      if (!el) {
        this.place(dot);
        return;
      }
      if (dot.reason) el.title = `${dot.label} — ${dot.message ?? dot.reason}`;
      queue.push({ el, from, to: dot.state });
      requestFlush();
    },

    /** 0..1 backpressure glow, driven by payment-queue depth. */
    setPressure(laneId, value) {
      const lane = lanes.get(laneId);
      if (!lane) return;
      const clamped = Math.max(0, Math.min(1, value));
      if (clamped <= 0) {
        lane.lane.removeAttribute('data-pressure');
        lane.lane.style.removeProperty('--pressure');
        return;
      }
      lane.lane.dataset.pressure = '';
      lane.lane.style.setProperty('--pressure', clamped.toFixed(3));
    },
  };
}
