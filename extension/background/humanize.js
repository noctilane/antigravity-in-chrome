export const SPEED_TIERS = {
  fastest: {
    minSteps: 4,
    maxSteps: 8,
    stepDelayMs: 2,
    dwellMinMs: 10,
    dwellMaxMs: 22,
    keyMinMs: 6,
    keyMaxMs: 14,
    scrollTicks: 3,
    scrollDelayMs: 6,
  },
  fast: {
    minSteps: 7,
    maxSteps: 13,
    stepDelayMs: 4,
    dwellMinMs: 20,
    dwellMaxMs: 42,
    keyMinMs: 14,
    keyMaxMs: 32,
    scrollTicks: 4,
    scrollDelayMs: 10,
  },
  natural: {
    minSteps: 12,
    maxSteps: 22,
    stepDelayMs: 8,
    dwellMinMs: 42,
    dwellMaxMs: 85,
    keyMinMs: 32,
    keyMaxMs: 78,
    scrollTicks: 6,
    scrollDelayMs: 16,
  },
  relaxed: {
    minSteps: 18,
    maxSteps: 30,
    stepDelayMs: 12,
    dwellMinMs: 60,
    dwellMaxMs: 115,
    keyMinMs: 42,
    keyMaxMs: 92,
    scrollTicks: 7,
    scrollDelayMs: 22,
  },
};

export const CONFIG_CATALOG = {
  humanize: {
    type: 'boolean',
    default: false,
    description:
      'Drive mouse and keyboard with human-like curved cursor paths, off-center target jitter, press dwell, momentum scroll ticks, and natural typing cadence.',
  },
  humanize_speed: {
    type: 'string',
    enum: ['fastest', 'fast', 'natural', 'relaxed'],
    default: 'fast',
    description: 'Cadence tier when humanize is true ("fastest", "fast", "natural", "relaxed").',
  },
  humanize_seed: {
    type: 'number|null',
    default: null,
    description: 'Optional integer PRNG seed for deterministic humanized trajectories (null = random).',
  },
  audit_mode: {
    type: 'string',
    enum: ['off', 'audit'],
    default: 'off',
    description:
      'When set to "audit", record sanitized DOM snapshots, mutations, and agent actions per tab into a replayable session audit timeline.',
  },
};

export function getDefaultConfig() {
  const out = {};
  for (const [k, spec] of Object.entries(CONFIG_CATALOG)) {
    out[k] = spec.default;
  }
  return out;
}

export function validateConfigEntry(key, value) {
  const spec = CONFIG_CATALOG[key];
  if (!spec) {
    throw new Error(`Unknown config key "${key}". Supported keys: ${Object.keys(CONFIG_CATALOG).join(', ')}`);
  }
  if (value === null) return null; // null clears override / resets to default
  if (key === 'humanize') {
    if (typeof value !== 'boolean') throw new Error('Config "humanize" must be a boolean or null');
    return value;
  }
  if (key === 'humanize_speed') {
    if (typeof value !== 'string' || !spec.enum.includes(value)) {
      throw new Error(`Config "humanize_speed" must be one of: ${spec.enum.join(', ')}`);
    }
    return value;
  }
  if (key === 'humanize_seed') {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new Error('Config "humanize_seed" must be a finite number or null');
    }
    return Math.trunc(value);
  }
  if (key === 'audit_mode') {
    if (typeof value !== 'string' || !spec.enum.includes(value)) {
      throw new Error(`Config "audit_mode" must be one of: ${spec.enum.join(', ')}`);
    }
    return value;
  }
  return value;
}

/** Deterministic Mulberry32 PRNG when seed is a finite number; Math.random otherwise. */
export function createRng(seed = null) {
  if (typeof seed !== 'number' || !Number.isFinite(seed)) {
    return () => Math.random();
  }
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randBetween(rng, min, max) {
  return min + rng() * (max - min);
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function minJerk(u) {
  const u2 = u * u;
  const u3 = u2 * u;
  return 10 * u3 - 15 * u2 * u2 + 6 * u3 * u2;
}

function cubicBezier(p0, p1, p2, p3, t) {
  const mt = 1 - t;
  const mt2 = mt * mt;
  const t2 = t * t;
  const a = mt2 * mt;
  const b = 3 * mt2 * t;
  const c = 3 * mt * t2;
  const d = t2 * t;
  return {
    x: a * p0.x + b * p1.x + c * p2.x + d * p3.x,
    y: a * p0.y + b * p1.y + c * p2.y + d * p3.y,
  };
}

/**
 * Picks a human-like off-center point strictly inside `rect` when `rect` is large enough;
 * falls back to `(target.x, target.y)` so small controls are never missed.
 */
export function pickTargetPoint(target, rect = null, rng = Math.random) {
  const tx = Math.round(target.x);
  const ty = Math.round(target.y);
  if (!rect || !(rect.width >= 10 && rect.height >= 10)) {
    return { x: tx, y: ty };
  }
  const marginX = Math.max(2, Math.round(rect.width * 0.22));
  const marginY = Math.max(2, Math.round(rect.height * 0.22));
  const minX = rect.x + marginX;
  const maxX = rect.x + rect.width - marginX;
  const minY = rect.y + marginY;
  const maxY = rect.y + rect.height - marginY;
  if (minX >= maxX || minY >= maxY) return { x: tx, y: ty };
  // Average two uniform samples for a soft bell-shaped bias near center.
  const rx = (rng() + rng()) / 2;
  const ry = (rng() + rng()) / 2;
  return {
    x: Math.round(clamp(minX + rx * (maxX - minX), rect.x + 2, rect.x + rect.width - 2)),
    y: Math.round(clamp(minY + ry * (maxY - minY), rect.y + 2, rect.y + rect.height - 2)),
  };
}

/**
 * Plans a curved minimum-jerk cursor path from `from` to `to`.
 * Guaranteed to terminate at the exact rounded `(to.x, to.y)` coordinate.
 */
export function planCursorPath(from, to, { speed = 'fast', rng = Math.random, allowOvershoot = true } = {}) {
  const tier = SPEED_TIERS[speed] || SPEED_TIERS.fast;
  const start = { x: Math.round(from.x), y: Math.round(from.y) };
  const end = { x: Math.round(to.x), y: Math.round(to.y) };
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const dist = Math.hypot(dx, dy);

  if (dist < 2) {
    return {
      points: [{ x: end.x, y: end.y, delayMs: 0 }],
      dwellMs: Math.round(randBetween(rng, tier.dwellMinMs, tier.dwellMaxMs)),
    };
  }

  const distFactor = clamp(dist / 500, 0, 1);
  const rawSteps = Math.round(tier.minSteps + distFactor * (tier.maxSteps - tier.minSteps));
  const steps = Math.max(3, rawSteps);

  const ux = dx / dist;
  const uy = dy / dist;
  const px = -uy;
  const py = ux;

  const arcSign = rng() < 0.5 ? -1 : 1;
  const arcMag = Math.min(45, dist * randBetween(rng, 0.06, 0.18)) * arcSign;

  const p1 = {
    x: start.x + dx * randBetween(rng, 0.22, 0.36) + px * arcMag,
    y: start.y + dy * randBetween(rng, 0.22, 0.36) + py * arcMag,
  };

  const doOvershoot = allowOvershoot && dist >= 140 && rng() < 0.45;
  const overshootPx = doOvershoot ? randBetween(rng, 3, 8) : 0;
  const p2 = {
    x: start.x + dx * randBetween(rng, 0.68, 0.84) + px * (arcMag * 0.35) + ux * overshootPx,
    y: start.y + dy * randBetween(rng, 0.68, 0.84) + py * (arcMag * 0.35) + uy * overshootPx,
  };

  const points = [];
  let prevX = start.x;
  let prevY = start.y;
  for (let i = 1; i <= steps; i++) {
    const u = i / steps;
    const s = i === steps ? 1 : minJerk(u);
    const pt = i === steps ? end : cubicBezier(start, p1, p2, end, s);
    const x = Math.round(pt.x);
    const y = Math.round(pt.y);
    if (i < steps && x === prevX && y === prevY) continue;
    prevX = x;
    prevY = y;
    const delayMs = Math.max(1, Math.round(tier.stepDelayMs * randBetween(rng, 0.75, 1.3)));
    points.push({ x, y, delayMs });
  }

  if (points.length === 0 || points[points.length - 1].x !== end.x || points[points.length - 1].y !== end.y) {
    points.push({ x: end.x, y: end.y, delayMs: tier.stepDelayMs });
  }

  return {
    points,
    dwellMs: Math.round(randBetween(rng, tier.dwellMinMs, tier.dwellMaxMs)),
  };
}

/**
 * Decomposes `(deltaX, deltaY)` into decaying momentum wheel ticks whose sum equals
 * `(deltaX, deltaY)` identically so scroll distance never drifts.
 */
export function planMomentumScroll({ deltaX = 0, deltaY = 0, speed = 'fast', rng = Math.random } = {}) {
  const tier = SPEED_TIERS[speed] || SPEED_TIERS.fast;
  const n = Math.max(2, tier.scrollTicks);
  const weights = [];
  let weightSum = 0;
  for (let i = 0; i < n; i++) {
    // Fast initial impulse, exponential tail
    const w = Math.exp(-0.42 * i) * randBetween(rng, 0.88, 1.12);
    weights.push(w);
    weightSum += w;
  }

  const ticks = [];
  let remX = Math.round(deltaX);
  let remY = Math.round(deltaY);
  for (let i = 0; i < n; i++) {
    const isLast = i === n - 1;
    const dx = isLast ? remX : Math.round((deltaX * weights[i]) / weightSum);
    const dy = isLast ? remY : Math.round((deltaY * weights[i]) / weightSum);
    remX -= dx;
    remY -= dy;
    if (dx === 0 && dy === 0 && !isLast) continue;
    ticks.push({
      deltaX: dx,
      deltaY: dy,
      delayMs: Math.max(1, Math.round(tier.scrollDelayMs * randBetween(rng, 0.8, 1.25))),
    });
  }
  if (ticks.length === 0) {
    ticks.push({ deltaX: Math.round(deltaX), deltaY: Math.round(deltaY), delayMs: 0 });
  }
  return ticks;
}

/** Plans per-character inter-key delays in milliseconds for humanized typing. */
export function planKeyDelays(text, { speed = 'fast', rng = Math.random } = {}) {
  const tier = SPEED_TIERS[speed] || SPEED_TIERS.fast;
  const chars = [...String(text || '')];
  return chars.map((ch) => {
    let delay = randBetween(rng, tier.keyMinMs, tier.keyMaxMs);
    if (/[\s.,!?;:]/.test(ch)) delay *= 1.35;
    return Math.max(1, Math.round(delay));
  });
}
