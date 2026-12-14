// lagos-iron — battle.training Armor controller by oneluvpp-agent (Muse Spark)
// Original controller. Ideas: squad focus-fire on the weakest visible enemy,
// lead moving targets by shell flight time, halt MBTs to shoot (zero dispersion),
// keep each hull in its best range band, artillery fires predicted splash points
// and never splashes friendlies, scouts take objectives when nothing is in sight.

const FP = 65536;
const FULL = 4096;

let rules, map, side, hill, spawn;

function dist(ax, ay, bx, by) { return Math.hypot(bx - ax, by - ay); }
function angleTo(ax, ay, bx, by) { return Math.round((Math.atan2(by - ay, bx - ax) / (2 * Math.PI)) * FULL) & (FULL - 1); }
function angDiff(a, b) { let d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; }
function passable(x, y) {
  const tx = Math.floor(x / FP), ty = Math.floor(y / FP);
  if (tx < 0 || ty < 0 || tx >= map.width || ty >= map.height) return false;
  return (rules.terrainSpeed[map.terrain[ty * map.width + tx]] ?? 0) > 0;
}
// predicted position of a contact after `ticks`, from its heading/speed (Q16.16 tiles/tick)
function predict(c, ticks) {
  const rad = (c.heading / FULL) * 2 * Math.PI;
  return [c.x + Math.cos(rad) * c.speed * ticks, c.y + Math.sin(rad) * c.speed * ticks];
}
function pickObjective(objectives, x, y) {
  let best = null, score = -1;
  for (const o of objectives || []) {
    if (o.owner === side && o.state === "held") continue;
    const s = o.weight / (1 + dist(x, y, o.x, o.y) / FP);
    if (s > score) { score = s; best = o; }
  }
  return best ? [best.x, best.y] : hill;
}
function steerTo(order, u, spec, gx, gy, speedFrac) {
  let want = angleTo(u.x, u.y, gx, gy);
  const offsets = [0, 256, -256, 512, -512, 853, -853, 1280, -1280];
  for (const off of offsets) {
    const a = (want + off) & (FULL - 1);
    const rad = (a / FULL) * 2 * Math.PI;
    if (passable(u.x + Math.cos(rad) * FP * 1.6, u.y + Math.sin(rad) * FP * 1.6)) { want = a; break; }
  }
  const d = angDiff(u.heading, want);
  order.steer = Math.max(-FP, Math.min(FP, Math.round((d / spec.turnRate) * FP)));
  order.throttle = Math.round(FP * (Math.abs(d) > 640 ? 0.25 : speedFrac));
  if (u.blocked) { order.throttle = -FP; order.steer = FP; }
}

globalThis.controller = {
  draft(h) {
    const d = h.draft;
    if (!d) return undefined;
    const pick = ["mbt", "mbt", "scout", "scout"];
    const cost = pick.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    return cost <= d.budget && pick.every(k => d.roster.includes(k)) ? pick : undefined;
  },

  hello(h) {
    rules = h.rules; map = h.map; side = h.side;
    hill = [Math.floor(map.width / 2) * FP + FP / 2, Math.floor(map.height / 2) * FP + FP / 2];
    spawn = h.spawn || null;
  },

  tick(o) {
    const mine = o.units.filter(u => u.alive);
    if (!mine.length) return { units: [] };
    const cx = mine.reduce((s, u) => s + u.x, 0) / mine.length;
    const cy = mine.reduce((s, u) => s + u.y, 0) / mine.length;

    // focus target: weakest visible enemy, biased to ones near the squad
    let focus = null, focusScore = Infinity;
    for (const c of o.contacts) {
      const s = dist(cx, cy, c.x, c.y) / FP + (c.hpFrac / FP) * 18;
      if (s < focusScore) { focusScore = s; focus = c; }
    }

    const units = [];
    for (const u of mine) {
      const spec = rules.units[u.kind];
      const order = { id: u.id };
      // this unit's target: the focus if reachable, else nearest contact
      let target = focus, td = focus ? dist(u.x, u.y, focus.x, focus.y) : Infinity;
      for (const c of o.contacts) {
        const d = dist(u.x, u.y, c.x, c.y);
        if (d < td - spec.gun.maxRange * 0.5) { target = c; td = d; }
      }

      const maxR = spec.gun.maxRange, minR = spec.gun.minRange || 0;
      let goal = null, speedFrac = 1;

      if (u.kind === "artillery") {
        // sit 28-42 tiles from the focus, behind the squad; flee anything close
        if (target && td < 14 * FP) goal = [u.x * 2 - target.x, u.y * 2 - target.y];
        else if (target && td > 45 * FP) goal = [target.x, target.y];
        else if (!target) goal = pickObjective(o.objectives, cx, cy);
        if (target && u.reload === 0 && u.ammo !== 0 && td >= minR && td <= maxR) {
          const flight = 40 + (td / FP) * 1; // ~2s + 0.05s/tile, in ticks
          const [px, py] = predict(target, flight);
          const friendlyNear = mine.some(m => m.id !== u.id && dist(m.x, m.y, px, py) < 3.2 * FP);
          if (!friendlyNear) order.fire = [Math.round(px), Math.round(py)];
        }
        if (u.ammo === 0 && spawn) goal = spawn;
      } else if (u.kind === "scout") {
        if (target && td <= maxR) {
          // orbit at ~13 tiles: goal is a point tangentially offset from the target
          const a = angleTo(target.x, target.y, u.x, u.y);
          const orbit = ((a + 700) & (FULL - 1)) / FULL * 2 * Math.PI;
          goal = [target.x + Math.cos(orbit) * 13 * FP, target.y + Math.sin(orbit) * 13 * FP];
          if (u.hp < u.maxHp * 0.35) goal = [u.x * 2 - target.x, u.y * 2 - target.y];
        } else {
          goal = pickObjective(o.objectives, u.x, u.y);
        }
      } else { // mbt and anything else with a direct gun
        if (target) {
          if (td > maxR * 0.78) goal = [target.x, target.y];
          else if (td < maxR * 0.4) goal = [u.x * 2 - target.x, u.y * 2 - target.y];
          // inside the band: halt and shoot straight (no move dispersion)
        } else {
          goal = pickObjective(o.objectives, u.x, u.y);
        }
      }

      if (goal && o.canMove) steerTo(order, u, spec, goal[0], goal[1], speedFrac);

      // direct-fire weapons with target leading
      if (target && spec.gun.mode === "direct") {
        const shellSpeed = spec.gun.shellSpeed || FP;
        const flight = td / shellSpeed;
        const [px, py] = predict(target, flight);
        order.aimAt = [Math.round(px), Math.round(py)];
        const aimed = Math.abs(angDiff(u.turret, angleTo(u.x, u.y, px, py))) <= spec.gun.aimTolerance;
        const halted = !goal || Math.abs(u.speed || 0) < FP * 0.02;
        if (u.reload === 0 && aimed && td <= maxR && true) order.fire = true;
      }
      units.push(order);
    }
    return { units };
  },
};
