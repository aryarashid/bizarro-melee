#!/usr/bin/env node
/**
 * End-to-end verification suite for Bizarro Melee (dpad.games browser build).
 * Runs:
 *   1. Roster, stage, and Melee knockback physics unit tests (Node ESM).
 *   2. Headless simulation tests (movement, wavedash, combat, Home-Run Derby, Master Mitt).
 *   3. Reproducible dpad ZIP build + cross-origin iframe CSP/sandbox Playwright proof
 *      (desktop 1280x720, narrow desktop/iframe 768x520 + 960x540 keyboard cue, mobile portrait 390x844,
 *       touch targets & HUD layout at 360x640/390x844/667x375/844x390/1024x768,
 *       landscape-phone Character Select at 667x375/740x360/844x390 (2P and 4P),
 *       legacy opaque sandbox, denied localStorage,
 *       zero external requests, zero console errors, screenshots for visual review).
 */

import assert from 'node:assert/strict';
import cp from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const ZIP_PATH = path.join(ROOT, 'dist', 'bizarro-melee-dpad.zip');
const OUT_DIR = process.argv[2] ? path.resolve(process.argv[2]) : path.join(os.tmpdir(), 'bizarro-melee-proof');

const PER_GAME_SANDBOX = 'allow-scripts allow-same-origin allow-pointer-lock allow-forms';
const LEGACY_SANDBOX = 'allow-scripts';

async function runUnitTests() {
  console.log('\n--- 1. Unit & Simulation Tests ---');
  const { computeMeleeKnockback, STATE, MOVE, MODE } = await import('../web/js/constants.js');
  const { ROSTER, SAGGING_BAG, MASTER_MITT, getFighterById } = await import('../web/js/roster.js');
  const { STAGES, HOMERUN_STAGE, resolveStagePlatforms, resolveStageSolids, getSurfaceY } = await import('../web/js/stages.js');
  const { createMatch, stepMatch, spawnItemNow } = await import('../web/js/physics.js');
  const { computeCpuInput } = await import('../web/js/ai.js');
  const { createEmptyInput } = await import('../web/js/input.js');

  assert.equal(ROSTER.length, 28, 'Expected all 28 playable Bizarro Melee fighters');
  const ids = new Set(ROSTER.map((f) => f.id));
  assert.equal(ids.size, 28, 'All 28 fighter IDs must be unique');
  for (const f of ROSTER) {
    assert.ok(f.name && f.parodyOf && f.name.toLowerCase() !== f.parodyOf.toLowerCase(),
      `Fighter ${f.id} must have distinct parody name`);
    assert.ok(f.palettes.length >= 4, `Fighter ${f.id} needs 4 palettes`);
    assert.ok(f.moves[MOVE.JAB] && f.moves[MOVE.UP_B] && f.moves[MOVE.DOWN_B], `Fighter ${f.id} missing moves`);
    for (const coreKey of [MOVE.JAB, MOVE.FTILT, MOVE.FAIR, MOVE.BAIR, MOVE.DAIR]) {
      const mv = f.moves[coreKey];
      assert.ok(mv && Number.isFinite(mv.startup) && Number.isFinite(mv.active) && Number.isFinite(mv.endlag),
        `Fighter ${f.id} ${coreKey} missing valid frame data`);
      assert.ok(Array.isArray(mv.hitboxes) && mv.hitboxes.length >= 2,
        `Fighter ${f.id} ${coreKey} must have multi-region sweet/sour hitboxes`);
    }
  }
  console.log('PASS: All 28 Bizarro fighters + 140 sweet/sour normal frame-data snapshots validated');

  const { ITEM_DEF, ITEM_LIST, CRITTER_SUMMONS } = await import('../web/js/items.js');
  const { EVENTS } = await import('../web/js/events.js');
  const { BIZARRO_INTERN } = await import('../web/js/roster.js');
  assert.equal(ITEM_LIST.length, 24, 'Expected all 24 Bizarro Melee items');
  assert.equal(CRITTER_SUMMONS.length, 8, 'Expected all 8 Critter Capsule summons');
  assert.equal(STAGES.length, 29, 'Expected all 29 Bizarro Melee VS stages');
  assert.equal(EVENTS.length, 9, 'Expected all 9 Bizarro Event Matches');

  // Verify 100% GLB mesh-name parity for all 24 items & 8 summons in web/assets/models/items.glb
  const itemsGlbBuf = fs.readFileSync(path.join(ROOT, 'web', 'assets', 'models', 'items.glb'));
  assert.equal(itemsGlbBuf.subarray(0, 4).toString('ascii'), 'glTF', 'items.glb must have valid glTF magic header');
  const itemsGlbJsonLen = itemsGlbBuf.readUInt32LE(12);
  const itemsGlbJson = JSON.parse(itemsGlbBuf.subarray(20, 20 + itemsGlbJsonLen).toString('utf8'));
  const itemsGlbRootIndices = itemsGlbJson.scenes?.[itemsGlbJson.scene ?? 0]?.nodes || [];
  const itemsGlbMeshKeys = new Set(
    (itemsGlbRootIndices.length ? itemsGlbRootIndices.map((idx) => itemsGlbJson.nodes?.[idx]?.name) : (itemsGlbJson.nodes || []).map((n) => n.name))
      .filter(Boolean)
  );
  for (const item of ITEM_LIST) {
    assert.ok(item.mesh && itemsGlbMeshKeys.has(item.mesh), `Item ${item.id} mesh "${item.mesh}" missing from web/assets/models/items.glb`);
    assert.ok(Number.isFinite(item.weight) && item.weight > 0, `Item ${item.id} has invalid spawn weight`);
    assert.ok(Number.isFinite(item.despawnFrames) && item.despawnFrames >= 300, `Item ${item.id} has invalid despawnFrames`);
  }
  for (const summon of CRITTER_SUMMONS) {
    assert.ok(summon.mesh && itemsGlbMeshKeys.has(summon.mesh), `Summon ${summon.id} mesh "${summon.mesh}" missing from web/assets/models/items.glb`);
    assert.ok(Number.isFinite(summon.duration) && summon.duration > 0, `Summon ${summon.id} has invalid duration`);
  }

  // Verify all 29 stages: spawns sit over solid surfaces (unclipped), blastzones & cameraBounds enclose stage geometry
  for (const st of STAGES) {
    const bz = st.blastzones;
    const cb = st.cameraBounds;
    assert.ok(bz && cb && bz.left < cb.left && cb.right < bz.right && bz.bottom < cb.bottom && cb.top < bz.top,
      `Stage ${st.id} has invalid blastzones/cameraBounds`);
    const solids = resolveStageSolids(st, 0);
    const plats = resolveStagePlatforms(st, 0);
    assert.ok(solids.length > 0, `Stage ${st.id} must have at least one solid surface`);
    for (const s of solids) {
      const topL = getSurfaceY(s, s.x);
      const topR = getSurfaceY(s, s.x + s.w);
      const bot = s.y - s.h;
      if (s.walkOff) {
        assert.ok(s.x >= bz.left && s.x + s.w <= bz.right && Math.max(topL, topR) < bz.top && bot > bz.bottom,
          `Walk-off solid on ${st.id} exceeds blastzones`);
      } else {
        assert.ok(s.x > bz.left + 120 && s.x + s.w < bz.right - 120 && Math.max(topL, topR) < bz.top - 120 && bot > bz.bottom + 80,
          `Solid on ${st.id} lacks recovery margin inside blastzones`);
      }
    }
    for (const p of plats) {
      const pTopL = getSurfaceY(p, p.x);
      const pTopR = getSurfaceY(p, p.x + p.w);
      assert.ok(p.x > bz.left && p.x + p.w < bz.right && Math.max(pTopL, pTopR) < bz.top && Math.min(pTopL, pTopR) > bz.bottom,
        `Platform ${p.id} on ${st.id} exceeds blastzones`);
    }
    assert.ok(st.respawnPoint && st.respawnPoint.x > bz.left && st.respawnPoint.x < bz.right &&
      st.respawnPoint.y > bz.bottom && st.respawnPoint.y < bz.top, `Stage ${st.id} respawnPoint outside blastzones`);
    assert.ok(Array.isArray(st.spawns) && st.spawns.length >= 4, `Stage ${st.id} needs at least 4 spawn points`);
    for (const [si, sp] of st.spawns.entries()) {
      assert.ok(sp.x > bz.left && sp.x < bz.right && sp.y > bz.bottom && sp.y < bz.top,
        `Stage ${st.id} spawn[${si}] outside blastzones`);
      const supporting = solids.filter((s) => sp.x >= s.x && sp.x <= s.x + s.w && getSurfaceY(s, sp.x) <= sp.y);
      assert.ok(supporting.length > 0, `Stage ${st.id} spawn[${si}] (${sp.x},${sp.y}) is not over a solid surface`);
      const clipped = solids.some((s) => sp.x >= s.x && sp.x <= s.x + s.w && sp.y < getSurfaceY(s, sp.x) && sp.y > s.y - s.h);
      assert.equal(clipped, false, `Stage ${st.id} spawn[${si}] (${sp.x},${sp.y}) is clipped inside solid geometry`);
      const landFloor = [...plats, ...solids]
        .filter((s) => sp.x >= s.x && sp.x <= s.x + s.w && getSurfaceY(s, sp.x) <= sp.y)
        .sort((a, b) => getSurfaceY(b, sp.x) - getSurfaceY(a, sp.x))[0];
      const landY = getSurfaceY(landFloor, sp.x);
      const headBlocked = solids.some((s) => s !== landFloor && sp.x >= s.x && sp.x <= s.x + s.w &&
        landY < getSurfaceY(s, sp.x) - 1 && landY + 72 > s.y - s.h);
      assert.equal(headBlocked, false, `Stage ${st.id} spawn[${si}] (${sp.x},${sp.y}) lacks vertical head clearance`);
    }
  }

  const validFighterIds = new Set([...ids, SAGGING_BAG.id, MASTER_MITT.id, BIZARRO_INTERN.id]);
  for (const ev of EVENTS) {
    assert.ok(ev.title && ev.subtitle, `Event ${ev.id} must have title and subtitle`);
    assert.ok(Number.isFinite(ev.stocks) && ev.stocks >= 1 && ev.stocks <= 9, `Event ${ev.id} has invalid stocks`);
    assert.ok(Number.isFinite(ev.timeSeconds) && ev.timeSeconds >= 60, `Event ${ev.id} has invalid timeSeconds`);
    assert.ok(STAGES.some((s) => s.id === ev.stageId), `Event ${ev.id} has unknown stage ${ev.stageId}`);
    if (ev.itemPool) {
      for (const itemId of ev.itemPool) {
        assert.ok(Object.hasOwn(ITEM_DEF, itemId), `Event ${ev.id} references unknown itemId: ${itemId}`);
      }
    }
    for (const pl of ev.players) {
      assert.ok(validFighterIds.has(pl.fighterId), `Event ${ev.id} references unknown fighterId: ${pl.fighterId}`);
    }
  }
  const movedPlats = resolveStagePlatforms(STAGES.find((s) => s.id === 'randalls-tax-shelter'), 300);
  assert.ok(movedPlats.some((p) => p.id === 'scandall'), 'Scandall cloud platform resolves');
  console.log('PASS: All 29 stages (spawns/solid/blastzones/cameraBounds), 9 Event Matches, 24 items + 8 summons (items.glb parity) validated');

  // Melee knockback formula sanity
  const kbLight = computeMeleeKnockback(100, 14, 76, 40, 100);
  const kbHeavy = computeMeleeKnockback(100, 14, 122, 40, 100);
  assert.ok(kbLight > kbHeavy, 'Lighter fighter (Faux) should take more KB than heavier (Sourzer)');
  const kbZero = computeMeleeKnockback(10, 14, 100, 40, 100);
  const kbHigh = computeMeleeKnockback(120, 14, 100, 40, 100);
  assert.ok(kbHigh > kbZero * 2, 'Higher percent scales knockback significantly');
  const kbShine0 = computeMeleeKnockback(0, 6, 76, 0, 100, 82);
  const kbShine150 = computeMeleeKnockback(150, 6, 76, 0, 100, 82);
  assert.equal(kbShine0, kbShine150, 'Set-KB move (Shine) should be percent-independent');
  console.log('PASS: Exact Melee knockback formula validated');

  // Simulation test: movement, wavedash, attack hit, and 600-frame CPU battle
  const match = createMatch({
    mode: MODE.VS_STOCK,
    stageId: 'arguefield',
    stocks: 4,
    players: [
      { port: 0, fighterId: 'faux', paletteIndex: 0, isCpu: false, name: 'P1' },
      { port: 1, fighterId: 'garth', paletteIndex: 0, isCpu: true, cpuLevel: 6, name: 'CPU' },
    ],
  });
  match.status = 'playing';
  match.introTimer = 0;

  // Test walking/dashing right
  const startX = match.fighters[0].x;
  for (let i = 0; i < 20; i++) {
    const inp = createEmptyInput();
    inp.moveX = 1;
    stepMatch(match, [inp, createEmptyInput()]);
  }
  assert.ok(match.fighters[0].x > startX + 30, 'Fighter moves right on input');

  // Test wavedash (jump -> diagonal down-right airdodge shortly after takeoff)
  match.fighters[0].x = 0;
  match.fighters[0].y = 0;
  match.fighters[0].grounded = true;
  match.fighters[0].state = STATE.IDLE;
  let sawWavedash = false;
  for (let i = 0; i < 25; i++) {
    const inp = createEmptyInput();
    if (i === 0) { inp.jump = true; inp.jumpPressed = true; }
    if (i === 4) { inp.moveX = 0.8; inp.moveY = -0.6; inp.shield = true; inp.shieldPressed = true; }
    stepMatch(match, [inp, createEmptyInput()]);
    if (match.events.some((e) => e.type === 'wavedash')) sawWavedash = true;
  }
  assert.ok(sawWavedash || match.fighters[0].wavedashCount > 0, 'Wavedash should trigger wavedash event/counter');

  // Test Power-Shield counter tracks melee power-shields cleanly
  const psMatch = createMatch({
    mode: MODE.VS_STOCK,
    stageId: 'arguefield',
    stocks: 4,
    players: [
      { port: 0, fighterId: 'faux', paletteIndex: 0, isCpu: false, name: 'P1' },
      { port: 1, fighterId: 'garth', paletteIndex: 0, isCpu: false, name: 'P2' },
    ],
  });
  psMatch.status = 'playing';
  psMatch.introTimer = 0;
  psMatch.fighters[0].x = -24; psMatch.fighters[0].y = 0; psMatch.fighters[0].facing = 1;
  psMatch.fighters[1].x = 24;  psMatch.fighters[1].y = 0; psMatch.fighters[1].facing = -1;
  for (let i = 0; i < 16; i++) {
    const p1 = createEmptyInput();
    const p2 = createEmptyInput();
    if (i === 0) { p1.attack = true; p1.attackPressed = true; } // Faux Jab (startup 2)
    if (i === 1) { p2.shield = true; p2.shieldPressed = true; } // Garth raises shield 1 frame before impact
    else if (i > 1 && i < 6) { p2.shield = true; }
    stepMatch(psMatch, [p1, p2]);
  }
  assert.ok(psMatch.fighters[1].powerShieldCount >= 1,
    `Expected Power-Shield counter >= 1 on 1-frame shield parry, got ${psMatch.fighters[1].powerShieldCount}`);

  // Regression: defensive specials (Stone Armor, Counter, Cape/Reflector) must account for startup & active window before committing
  for (const [label, fid, eta, frameStart, expectCounter] of [
    ['Atticus Stone ETA 5 phase 65', 'atticus-khomeini', 5, 3, false],
    ['Troy 6f Counter ETA 4', 'troy', 4, 4, false],
    ['Garth 5f Counter ETA 4', 'garth', 4, 4, false],
    ['Garth 5f Counter ETA 5', 'garth', 5, 4, true],
  ]) {
    const dm = createMatch({
      mode: MODE.VS_STOCK, stageId: 'arguefield', stocks: 3, seed: 1,
      players: [
        { port: 0, fighterId: 'faux', paletteIndex: 0, isCpu: false, name: 'P1' },
        { port: 1, fighterId: fid, paletteIndex: 0, isCpu: true, cpuLevel: 9, name: 'CPU' },
      ],
    });
    dm.status = 'playing'; dm.introTimer = 0; dm.frame = frameStart;
    const faux = dm.fighters[0], cpu = dm.fighters[1];
    faux.x = -25; faux.y = 0; faux.facing = 1;
    cpu.x = 25; cpu.y = 0; cpu.facing = -1;
    const fsmash = faux.def.moves[MOVE.FSMASH];
    faux.state = STATE.ATTACK; faux.moveKey = MOVE.FSMASH; faux.moveData = fsmash;
    faux.moveFrame = fsmash.startup - eta;
    let countered = false;
    for (let i = 0; i < 10; i++) {
      stepMatch(dm, [createEmptyInput(), computeCpuInput(dm, cpu)]);
      if (dm.events.some((e) => e.type === 'counter')) countered = true;
    }
    assert.equal(cpu.percent, 0, `${label}: CPU must not eat damage in unarmored/inactive startup (got ${cpu.percent}%)`);
    if (expectCounter) {
      assert.ok(countered, `${label}: CPU should counter when ETA covers startup`);
    } else {
      assert.ok(cpu.powerShieldCount >= 1, `${label}: CPU should shield/Power-Shield when special startup exceeds ETA`);
    }
  }
  for (const [label, fid, lvl, eta, expectReflect] of [
    ['Dr. Bario 8f Cape ETA 5', 'dr-bario', 9, 5.0, false],
    ['Dr. Bario 8f Cape ETA 8', 'dr-bario', 7, 8.0, true],
    ['Faux 5f Shine ETA 4.4', 'faux', 9, 4.4, false],
  ]) {
    const pm = createMatch({
      mode: MODE.VS_STOCK, stageId: 'arguefield', stocks: 3, seed: 1,
      players: [
        { port: 0, fighterId: 'dr-bario', paletteIndex: 0, isCpu: false, name: 'P1' },
        { port: 1, fighterId: fid, paletteIndex: 1, isCpu: true, cpuLevel: lvl, name: 'CPU' },
      ],
    });
    pm.status = 'playing'; pm.introTimer = 0; pm.frame = 0;
    const a = pm.fighters[0], b = pm.fighters[1];
    a.x = -360; a.y = 0; a.facing = 1;
    b.x = 40; b.y = 0; b.facing = -1;
    const reach = b.def.stats.shieldRadius + 8;
    const vx = 12;
    pm.projectiles.push({
      ownerPort: 0, port: 0, x: b.x - (reach + eta * vx), y: b.y + 34, vx, vy: 0, r: 8,
      damage: 9, bkb: 20, kbg: 50, angle: 45, life: 60, age: 0, style: 'pill',
      moveKey: MOVE.NEUTRAL_B, moveData: a.def.moves[MOVE.NEUTRAL_B], hitTargets: new Set(),
      reflections: 0, varied: 1, mult: 1, facing: 1,
    });
    let reflected = false;
    for (let i = 0; i < 14; i++) {
      stepMatch(pm, [createEmptyInput(), computeCpuInput(pm, b)]);
      if (pm.events.some((e) => e.type === 'reflect')) reflected = true;
    }
    assert.equal(b.percent, 0, `${label}: CPU must take 0% damage vs incoming projectile (got ${b.percent}%)`);
    if (expectReflect) assert.ok(reflected, `${label}: CPU should reflect projectile when ETA covers cape startup`);
  }
  console.log('PASS: Movement, wavedash, Power-Shield stat & AI defensive-startup physics validated');

  // Full 600-frame CPU vs CPU battle sanity (no NaNs, attacks connect)
  const aiMatch = createMatch({
    mode: MODE.VS_STOCK,
    stageId: 'final-obligation',
    stocks: 3,
    players: [
      { port: 0, fighterId: 'captain-pigeon', paletteIndex: 0, isCpu: true, cpuLevel: 7, name: 'Pigeon' },
      { port: 1, fighterId: 'falcont', paletteIndex: 1, isCpu: true, cpuLevel: 7, name: 'Falcont' },
    ],
  });
  aiMatch.status = 'playing';
  aiMatch.introTimer = 0;
  let hits = 0;
  for (let frame = 0; frame < 600; frame++) {
    const inputs = aiMatch.fighters.map((f) => computeCpuInput(aiMatch, f));
    stepMatch(aiMatch, inputs);
    for (const e of aiMatch.events) {
      if (e.type === 'hit') hits++;
    }
    for (const f of aiMatch.fighters) {
      assert.ok(Number.isFinite(f.x) && Number.isFinite(f.y) && Number.isFinite(f.percent),
        `Non-finite fighter state at frame ${frame}`);
    }
  }
  assert.ok(hits > 0, `Expected AI fighters to land hits in 600 frames (got ${hits})`);
  console.log(`PASS: 600-frame AI battle ran cleanly with ${hits} hits landed`);

  // Home-Run Derby (nonzero launch + 0-ft timeout draw) & Master Mitt sanity
  const hrMatch = createMatch({
    mode: MODE.HOMERUN,
    stageId: HOMERUN_STAGE.id,
    players: [
      { port: 0, fighterId: 'dadondorf', paletteIndex: 0, isCpu: false, name: 'P1' },
      { port: 1, fighterId: SAGGING_BAG.id, paletteIndex: 0, isCpu: true, cpuLevel: 1, name: 'Sagging Bag' },
    ],
  });
  hrMatch.status = 'playing';
  hrMatch.introTimer = 0;
  // Position Dadondorf beside Sagging Bag at 90% and land a clean forward smash launch
  hrMatch.fighters[0].x = hrMatch.fighters[1].x - 52;
  hrMatch.fighters[0].y = hrMatch.fighters[1].y;
  hrMatch.fighters[0].facing = 1;
  hrMatch.fighters[1].percent = 95;
  for (let i = 0; i < 150; i++) {
    const inp = createEmptyInput();
    if (i === 0) { inp.cStickX = 1; }
    stepMatch(hrMatch, [inp, createEmptyInput()]);
  }
  assert.ok(Number.isFinite(hrMatch.homerun.maxDistanceFt) && hrMatch.homerun.maxDistanceFt > 50,
    `Expected nonzero Home-Run Derby launch > 50 ft, got ${hrMatch.homerun.maxDistanceFt}`);

  // 0-ft Home-Run Derby timeout must NOT award winnerPort = 0
  const hrZero = createMatch({
    mode: MODE.HOMERUN,
    stageId: HOMERUN_STAGE.id,
    timeSeconds: 1,
    players: [
      { port: 0, fighterId: 'faux', paletteIndex: 0, isCpu: false, name: 'P1' },
      { port: 1, fighterId: SAGGING_BAG.id, paletteIndex: 0, isCpu: true, cpuLevel: 1, name: 'Sagging Bag' },
    ],
  });
  hrZero.status = 'playing';
  hrZero.introTimer = 0;
  hrZero.timeLeftFrames = 2;
  for (let i = 0; i < 10 && hrZero.status !== 'ended'; i++) {
    stepMatch(hrZero, [createEmptyInput(), createEmptyInput()]);
  }
  assert.equal(hrZero.status, 'ended', '0-ft Home-Run Derby should end at timeout');
  assert.equal(hrZero.winnerPort, null, '0-ft Home-Run Derby must finish with winnerPort === null');

  // Multi-Man credited KO alignment: unhit intern falling off does NOT increment multimanKos
  const mmMatch = createMatch({
    mode: MODE.MULTIMAN,
    stageId: 'arguefield',
    stocks: 1,
    players: [
      { port: 0, fighterId: 'faux', paletteIndex: 0, isCpu: false, name: 'P1' },
      { port: 1, fighterId: BIZARRO_INTERN.id, paletteIndex: 0, isCpu: true, cpuLevel: 3, name: 'Intern #1' },
      { port: 2, fighterId: BIZARRO_INTERN.id, paletteIndex: 1, isCpu: true, cpuLevel: 4, name: 'Intern #2' },
    ],
  });
  mmMatch.status = 'playing';
  mmMatch.introTimer = 0;
  mmMatch.fighters[1].grounded = false;
  mmMatch.fighters[1].lastHitBy = null;
  mmMatch.fighters[1].y = mmMatch.stage.blastzones.bottom - 100;
  stepMatch(mmMatch, mmMatch.fighters.map(() => createEmptyInput()));
  assert.equal(mmMatch.multimanKos || 0, 0, 'Uncredited intern self-destruct must not credit multimanKos');
  mmMatch.fighters[2].grounded = false;
  mmMatch.fighters[2].lastHitBy = 0;
  mmMatch.fighters[2].lastHitTimer = 60;
  mmMatch.fighters[2].y = mmMatch.stage.blastzones.bottom - 100;
  stepMatch(mmMatch, mmMatch.fighters.map(() => createEmptyInput()));
  assert.equal(mmMatch.multimanKos, 1, 'Credited intern KO must increment multimanKos');
  assert.equal(mmMatch.fighters[0].kos, 1, 'Credited intern KO must match P1 kos');

  // Online deterministic lockstep test: 10% packet loss + 6-frame (~100ms) one-way delay
  const { createOnlineSession, computeMatchChecksum, unpackOnlineInput } = await import('../web/js/dpad-sdk.js');
  const rawBypass = unpackOnlineInput({ inp: { attack: true, moveX: 1 } });
  assert.equal(rawBypass.attack, false, 'unpackOnlineInput must reject legacy raw data.inp bypass');
  assert.equal(rawBypass.moveX, 0, 'unpackOnlineInput must reject legacy raw data.inp bypass');

  const wireQueue = [];
  let wireTick = 0;
  let lossSeed = 1337;
  const nextRand = () => { lossSeed = (Math.imul(lossSeed, 1664525) + 1013904223) >>> 0; return lossSeed / 4294967296; };
  let hostMatch = null;
  let guestMatch = null;
  const mkNetMatch = (cfg) => {
    const m = createMatch({
      mode: MODE.ONLINE,
      seed: cfg.seed,
      stageId: cfg.stageId,
      stocks: cfg.stocks,
      timeSeconds: cfg.timeSeconds,
      itemFrequency: cfg.itemFrequency,
      players: [
        { port: 0, fighterId: cfg.hostFighter, paletteIndex: cfg.hostPalette, isCpu: false, name: 'Host' },
        { port: 1, fighterId: cfg.guestFighter, paletteIndex: cfg.guestPalette, isCpu: false, name: 'Guest' },
      ],
    });
    m.status = 'playing';
    m.introTimer = 0;
    return m;
  };
  const enqueueNet = (to, ch, payload, reliable) => {
    const bytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
    assert.ok(bytes <= 512, `Online P2P packet exceeded 512 bytes: ${bytes}`);
    if (!reliable && nextRand() < 0.10) return true; // 10% unreliable packet drop
    wireQueue.push({ to, deliverAt: wireTick + 6, payload: JSON.parse(JSON.stringify(payload)) });
    return true;
  };
  const validFighters = ROSTER.map((f) => f.id);
  const validStages = STAGES.map((s) => s.id);
  const hostSess = createOnlineSession({
    isHost: true,
    delayFrames: 'auto',
    validFighterIds: validFighters,
    validStageIds: validStages,
    send: (ch, payload, rel) => enqueueNet('guest', ch, payload, rel),
    onConfigReady: (cfg) => { hostMatch = mkNetMatch(cfg); },
  });
  const guestSess = createOnlineSession({
    isHost: false,
    delayFrames: 'auto',
    validFighterIds: validFighters,
    validStageIds: validStages,
    send: (ch, payload, rel) => enqueueNet('host', ch, payload, rel),
    onConfigReady: (cfg) => { guestMatch = mkNetMatch(cfg); },
  });
  // Verify unlimited timeSeconds: 0 is preserved AND non-playable fighter / invalid stage IDs are sanitized
  hostSess.startHandshake({
    seed: 424242, stageId: 'arguefield', stocks: 4, timeSeconds: 0,
    itemFrequency: 'off', hostFighter: 'faux', hostPalette: 0,
    guestFighter: 'garth', guestPalette: 1,
  });
  const badSanitizeSess = createOnlineSession({
    isHost: true, delayFrames: 3, validFighterIds: validFighters, validStageIds: validStages,
    send: () => true,
  });
  badSanitizeSess.startHandshake({ seed: 7, stageId: 'nonexistent-stage', timeSeconds: 0, hostFighter: 'master-mitt', guestFighter: 'sagging-bag' });
  let sanitizedCfg = null;
  const badGuest = createOnlineSession({
    isHost: false, delayFrames: 3, validFighterIds: validFighters, validStageIds: validStages,
    send: () => true, onConfigReady: (c) => { sanitizedCfg = c; },
  });
  badGuest.handlePacket({ t: 'cfg', seed: 7, stageId: 'nonexistent-stage', stocks: 4, timeSeconds: 0, itemFrequency: 'off', hostFighter: 'master-mitt', guestFighter: 'sagging-bag', delayFrames: 3 });
  assert.equal(sanitizedCfg.timeSeconds, 0, 'Online config must preserve unlimited timeSeconds: 0');
  assert.ok(validFighters.includes(sanitizedCfg.hostFighter), `Online config must reject non-playable hostFighter, got ${sanitizedCfg.hostFighter}`);
  assert.ok(validFighters.includes(sanitizedCfg.guestFighter), `Online config must reject non-playable guestFighter, got ${sanitizedCfg.guestFighter}`);
  assert.ok(validStages.includes(sanitizedCfg.stageId), `Online config must reject unknown stageId, got ${sanitizedCfg.stageId}`);

  let hostAttackTaps = 0;
  let guestObservedHostTaps = 0;
  for (let t = 0; t < 1800 && (!hostMatch || hostMatch.frame < 360 || !guestMatch || guestMatch.frame < 360); t++) {
    wireTick = t;
    for (let i = wireQueue.length - 1; i >= 0; i--) {
      if (wireQueue[i].deliverAt <= t) {
        const pkt = wireQueue.splice(i, 1)[0];
        if (pkt.to === 'host') hostSess.handlePacket(pkt.payload);
        else guestSess.handlePacket(pkt.payload);
      }
    }
    hostSess.tickHandshake();
    if (hostMatch && hostMatch.frame < 360) {
      const hInp = createEmptyInput();
      hInp.moveX = (t % 40 < 20) ? 1 : -1;
      if (t % 17 === 0 && hostMatch.frame < 340) { hInp.attack = true; hInp.attackPressed = true; hostAttackTaps++; }
      const res = hostSess.step(hInp);
      if (res.ready) {
        stepMatch(hostMatch, res.inputs);
        if (hostMatch.frame % 60 === 0) hostSess.recordLocalChecksum(hostMatch.frame, computeMatchChecksum(hostMatch));
      }
    }
    if (guestMatch && guestMatch.frame < 360) {
      const gInp = createEmptyInput();
      gInp.moveX = (t % 34 < 17) ? -1 : 1;
      if (t % 23 === 0) { gInp.jump = true; gInp.jumpPressed = true; }
      const res = guestSess.step(gInp);
      if (res.ready) {
        if (res.inputs[0].attackPressed) guestObservedHostTaps++;
        stepMatch(guestMatch, res.inputs);
        if (guestMatch.frame % 60 === 0) guestSess.recordLocalChecksum(guestMatch.frame, computeMatchChecksum(guestMatch));
      }
    }
  }
  // Flush final checksum packets
  for (let i = 0; i < wireQueue.length; i++) {
    const pkt = wireQueue[i];
    if (pkt.to === 'host') hostSess.handlePacket(pkt.payload);
    else guestSess.handlePacket(pkt.payload);
  }
  assert.ok(hostMatch && guestMatch, 'Online handshake must initialize both host and guest matches');
  assert.equal(hostSess.getStats().config.timeSeconds, 0, 'Agreed online config must keep timeSeconds: 0');
  assert.ok(hostSess.getStats().delayFrames >= 6, `Adaptive RTT delay should adapt to 6-frame one-way latency (got ${hostSess.getStats().delayFrames})`);
  assert.equal(hostMatch.frame, 360, 'Host must reach frame 360 under 10% packet loss');
  assert.equal(guestMatch.frame, 360, 'Guest must reach frame 360 under 10% packet loss');
  assert.equal(guestObservedHostTaps, hostAttackTaps, `Zero attack presses may be dropped (sent=${hostAttackTaps}, got=${guestObservedHostTaps})`);
  assert.equal(computeMatchChecksum(hostMatch), computeMatchChecksum(guestMatch), 'Host & Guest final match checksums must be bit-identical');
  assert.ok(hostSess.getStats().checksumsMatched >= 5 && hostSess.getStats().checksumMismatches === 0,
    `Expected >=5 matched checksums and 0 mismatches, got ${JSON.stringify(hostSess.getStats())}`);

  // Stale Round-1 input packet ignored on Rematch + FIFO stall queue preserving distinct taps & directions
  const rPkts = [];
  const rh = createOnlineSession({ isHost: true, delayFrames: 2, send: (ch, p) => { rPkts.push({ to: 'g', p: JSON.parse(JSON.stringify(p)) }); return true; } });
  const rg = createOnlineSession({ isHost: false, delayFrames: 2, send: (ch, p) => { rPkts.push({ to: 'h', p: JSON.parse(JSON.stringify(p)) }); return true; } });
  const flushR = () => { while (rPkts.length) { const x = rPkts.shift(); (x.to === 'h' ? rh : rg).handlePacket(x.p); } };
  rh.startHandshake({ seed: 111, stageId: 'arguefield', hostFighter: 'faux', guestFighter: 'garth' }); flushR();
  const staleInp = createEmptyInput(); staleInp.moveX = 1; staleInp.attack = staleInp.attackPressed = true;
  rh.step(staleInp);
  const heldStale = rPkts.find((x) => x.to === 'g' && x.p.t === 'in');
  rPkts.length = 0;
  rh.startHandshake({ seed: 222, stageId: 'arguefield', hostFighter: 'faux', guestFighter: 'garth' }); flushR();
  rg.handlePacket(heldStale.p);
  for (let i = 0; i < 6; i++) {
    rh.step(createEmptyInput()); flushR();
    const gr = rg.step(createEmptyInput()); flushR();
    if (gr.ready) assert.equal(gr.inputs[0].moveX, 0, 'Stale Round-1 packet must not leak into Rematch Round 2');
  }
  // FIFO stall queue: two distinct attack taps + C-stick flick arriving on drain tick + 20-tick stall preserving 10/10 attack edges
  rh.step(createEmptyInput()); rh.step(createEmptyInput());
  const tapR = createEmptyInput(); tapR.moveX = 1; tapR.attack = tapR.attackPressed = true;
  const tapL = createEmptyInput(); tapL.moveX = -1; tapL.attack = tapL.attackPressed = true;
  rh.step(tapR); rh.step(createEmptyInput()); rh.step(tapL);
  const recoveredDirs = [];
  let sawCStickFlick = false;
  for (let i = 0; i < 14; i++) {
    flushR();
    const drainInp = createEmptyInput();
    if (i === 0) drainInp.cStickX = -1;
    rh.step(drainInp);
    const gr = rg.step(createEmptyInput());
    if (gr.ready) {
      if (gr.inputs[0].attackPressed) recoveredDirs.push(gr.inputs[0].moveX);
      if (gr.inputs[0].cStickX <= -0.9) sawCStickFlick = true;
    }
  }
  assert.deepEqual(recoveredDirs, [1, -1], `Stall FIFO queue must preserve distinct taps and directions, got ${JSON.stringify(recoveredDirs)}`);
  assert.ok(sawCStickFlick, 'C-stick flick arriving on first FIFO drain tick must not be dropped');
  // 20-tick stall with 10 alternating attack taps & releases -> all 10 attack edges must survive
  const rh3 = createOnlineSession({ isHost: true, delayFrames: 2, send: (ch, p) => { rPkts.push({ to: 'g', p: JSON.parse(JSON.stringify(p)) }); return true; } });
  const rg3 = createOnlineSession({ isHost: false, delayFrames: 2, send: (ch, p) => { rPkts.push({ to: 'h', p: JSON.parse(JSON.stringify(p)) }); return true; } });
  const flush3 = () => { while (rPkts.length) { const x = rPkts.shift(); (x.to === 'h' ? rh3 : rg3).handlePacket(x.p); } };
  rh3.startHandshake({ seed: 444, stageId: 'arguefield', hostFighter: 'faux', guestFighter: 'garth' }); flush3();
  rh3.step(createEmptyInput()); rh3.step(createEmptyInput());
  for (let s = 0; s < 20; s++) {
    const inp = createEmptyInput();
    if (s % 2 === 0) { inp.attack = inp.attackPressed = true; }
    rh3.step(inp);
  }
  let longStallEdges = 0;
  for (let i = 0; i < 40; i++) {
    flush3();
    rh3.step(createEmptyInput());
    const gr = rg3.step(createEmptyInput());
    if (gr.ready && gr.inputs[0].attackPressed) longStallEdges++;
  }
  assert.equal(longStallEdges, 10, `20-tick stall must preserve all 10/10 attack edges (got ${longStallEdges})`);
  // 31 movement samples + 1 attack + 1 release at 32-entry capacity must NOT overwrite the attack edge, AND 1,0,1 C-stick sequence keeps neutral release
  const rh4 = createOnlineSession({ isHost: true, delayFrames: 2, send: (ch, p) => { rPkts.push({ to: 'g', p: JSON.parse(JSON.stringify(p)) }); return true; } });
  const rg4 = createOnlineSession({ isHost: false, delayFrames: 2, send: (ch, p) => { rPkts.push({ to: 'h', p: JSON.parse(JSON.stringify(p)) }); return true; } });
  const flush4 = () => { while (rPkts.length) { const x = rPkts.shift(); (x.to === 'h' ? rh4 : rg4).handlePacket(x.p); } };
  rh4.startHandshake({ seed: 555, stageId: 'arguefield', hostFighter: 'faux', guestFighter: 'garth' }); flush4();
  rh4.step(createEmptyInput()); rh4.step(createEmptyInput());
  for (let s = 0; s < 31; s++) { const m = createEmptyInput(); m.moveX = (s % 2 === 0) ? 0.5 : -0.5; rh4.step(m); }
  const atkCap = createEmptyInput(); atkCap.attack = atkCap.attackPressed = true; rh4.step(atkCap);
  rh4.step(createEmptyInput());
  let capAttacks = 0;
  for (let i = 0; i < 45; i++) {
    flush4(); rh4.step(createEmptyInput());
    const gr = rg4.step(createEmptyInput());
    if (gr.ready && gr.inputs[0].attackPressed) capAttacks++;
  }
  assert.equal(capAttacks, 1, `Release at 32-entry capacity must not overwrite queued attack (got ${capAttacks})`);
  // Stall recovery preserving neutral 0 re-arm frame between two C-stick flicks (1, 0, 1 -> guest receives 1, 0, 1, NOT 1, 1)
  const rh5 = createOnlineSession({ isHost: true, delayFrames: 2, send: (ch, p) => { rPkts.push({ to: 'g', p: JSON.parse(JSON.stringify(p)) }); return true; } });
  const rg5 = createOnlineSession({ isHost: false, delayFrames: 2, send: (ch, p) => { rPkts.push({ to: 'h', p: JSON.parse(JSON.stringify(p)) }); return true; } });
  const flush5 = () => { while (rPkts.length) { const x = rPkts.shift(); (x.to === 'h' ? rh5 : rg5).handlePacket(x.p); } };
  rh5.startHandshake({ seed: 666, stageId: 'arguefield', hostFighter: 'faux', guestFighter: 'garth' }); flush5();
  rh5.step(createEmptyInput()); rh5.step(createEmptyInput());
  const cFlick = createEmptyInput(); cFlick.cStickX = 1;
  rh5.step(cFlick);             // commits cStick=1 to targetFrame=4, then stalls on remote frame 2
  rh5.step(createEmptyInput()); // neutral 0 re-arm sampled while stalled
  rh5.step(cFlick);             // second cStick=1 flick sampled while stalled
  const guestCStickSeq = [];
  for (let i = 0; i < 16; i++) {
    flush5();
    rh5.step(createEmptyInput());
    const gr = rg5.step(createEmptyInput());
    if (gr.ready) guestCStickSeq.push(gr.inputs[0].cStickX);
  }
  const firstFlickIdx = guestCStickSeq.findIndex((v) => v >= 0.9);
  assert.ok(firstFlickIdx >= 0 && firstFlickIdx + 2 < guestCStickSeq.length,
    `Guest must receive C-stick flick sequence after stall (got ${JSON.stringify(guestCStickSeq)})`);
  assert.ok(
    guestCStickSeq[firstFlickIdx] >= 0.9 &&
    Math.abs(guestCStickSeq[firstFlickIdx + 1]) < 0.1 &&
    guestCStickSeq[firstFlickIdx + 2] >= 0.9,
    `Stall recovery must preserve neutral 0 re-arm between C-stick flicks (1,0,1), got ${JSON.stringify(guestCStickSeq.slice(firstFlickIdx, firstFlickIdx + 4))}`
  );
  // High-delay (10f) req recovery must always include requested frame data.f in 8-frame retransmission window
  const rh6 = createOnlineSession({ isHost: true, delayFrames: 10, send: (ch, p) => { rPkts.push({ to: 'g', p: JSON.parse(JSON.stringify(p)) }); return true; } });
  const rg6 = createOnlineSession({ isHost: false, delayFrames: 10, send: (ch, p) => { rPkts.push({ to: 'h', p: JSON.parse(JSON.stringify(p)) }); return true; } });
  const flush6 = () => { while (rPkts.length) { const x = rPkts.shift(); (x.to === 'h' ? rh6 : rg6).handlePacket(x.p); } };
  rh6.startHandshake({ seed: 777, stageId: 'arguefield', hostFighter: 'faux', guestFighter: 'garth' }); flush6();
  for (let i = 0; i < 10; i++) rh6.step(createEmptyInput());
  rPkts.length = 0; // drop host frames 10..19 while host is 10f ahead
  for (let i = 0; i < 11; i++) rg6.step(createEmptyInput()); // guest advances 0..9, stalls at f=10 & sends req(10)
  flush6();
  const recoveredHighDelay = rg6.step(createEmptyInput());
  assert.equal(recoveredHighDelay.ready, true, 'High-delay (10f) req(10) must deliver frame 10 and unblock guest');
  console.log(`PASS: Deterministic Online Lockstep (adaptive ${hostSess.getStats().delayFrames}f RTT + 10% loss + ${guestObservedHostTaps}/${hostAttackTaps} presses + rematch isolation + FIFO/C-stick 1,0,1/32-cap/10f-req + 0 desyncs) validated`);

  // Controller mapping regression test (8BitDo HID button 9 != Start, DualSense 054c raw HID mapping + analog triggers)
  const { InputManager } = await import('../web/js/input.js');
  const origNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  try {
    let mockPads = [];
    Object.defineProperty(globalThis, 'navigator', {
      value: { getGamepads: () => mockPads },
      configurable: true,
    });
    const im = new InputManager();
    // 8BitDo raw HID: button 9 is shield (RT), NOT menu Start!
    mockPads = [{
      index: 0, connected: true, mapping: '',
      id: '8BitDo Ultimate 2 Wireless (Vendor: 2dc8 Product: 6012)',
      axes: [0, 0, 0, 0, -1, 0, -1, -1],
      buttons: Array.from({ length: 16 }, (_, i) => ({ pressed: i === 9, value: i === 9 ? 1 : 0 })),
    }];
    const menu8 = im.pollMenu();
    assert.equal(menu8.start, false, '8BitDo raw HID button 9 (Right Trigger) must NOT trigger menu Start');
    const poll8 = im.poll(1, false)[0];
    assert.equal(poll8.shield, true, '8BitDo raw HID button 9 should trigger Shield');

    // DualSense raw HID (054c): button 1 = Cross (attack), axes[3]/axes[4] analog triggers after negative rest
    mockPads = [{
      index: 0, connected: true, mapping: '',
      id: 'DualSense Wireless Controller (Vendor: 054c Product: 0ce6)',
      axes: [0, 0, 0, -1, -1, 0],
      buttons: Array.from({ length: 16 }, (_, i) => ({ pressed: i === 1, value: i === 1 ? 1 : 0 })),
    }];
    const pollSonyRest = im.poll(1, false)[0];
    assert.equal(pollSonyRest.attack, true, 'DualSense raw HID button 1 should map to Attack');
    assert.equal(pollSonyRest.shield, false, 'DualSense raw HID resting triggers (-1) should not trigger Shield');
    mockPads = [{
      index: 0, connected: true, mapping: '',
      id: 'DualSense Wireless Controller (Vendor: 054c Product: 0ce6)',
      axes: [0, 0, 0, 0.0, -1, 0],
      buttons: Array.from({ length: 16 }, () => ({ pressed: false, value: 0 })),
    }];
    const pollSonyHalf = im.poll(1, false)[0];
    assert.equal(pollSonyHalf.lightShield, true, 'DualSense raw HID half-pulled L2 trigger should map to Light Shield');

    // Multi-controller (4P) regression tests:
    // 1) 4 simultaneous heterogeneous controllers (Xbox P1, DualSense HID P2, Switch Pro P3, 8BitDo HID P4)
    //    even when P1 has custom padProfile & padBinds, P2-P4 must auto-detect independently with zero cross-talk.
    const im4 = new InputManager();
    im4.setConfig({ padProfile: 'gamecube', padBinds: { attack: [3] } }); // P1 custom overrides
    const mkButtons = (len, pressedMap = {}) => Array.from({ length: len }, (_, i) => ({
      pressed: Boolean(pressedMap[i] && pressedMap[i] > 0.45),
      value: pressedMap[i] ?? 0,
    }));
    const padXbox = {
      index: 0, connected: true, mapping: 'standard',
      id: 'Xbox Wireless Controller (STANDARD GAMEPAD Vendor: 045e Product: 0b13)',
      axes: [0.9, 0, -0.85, 0], // Right on main stick, Left on C-stick
      buttons: mkButtons(16, { 3: 1 }), // P1 custom rebound attack = button 3
    };
    const padSony = {
      index: 2, connected: true, mapping: '', // Sparse browser slot index 2!
      id: 'DualSense Wireless Controller (Vendor: 054c Product: 0ce6)',
      axes: [-0.85, 0, 0, -1, -1, 0], // Left on main stick, resting triggers (-1)
      buttons: mkButtons(16, { 1: 1 }), // Sony HID Cross (button 1) = attack
    };
    const padSwitch = {
      index: 5, connected: true, mapping: 'standard', // Sparse slot index 5!
      id: 'Pro Controller (Vendor: 057e Product: 2009)',
      axes: [0, -0.8, 0, 0.9], // Down on main stick, Up on C-stick (note axis Y is inverted)
      buttons: mkButtons(16, { 1: 1, 2: 1 }), // Nintendo A (button 1) = attack, Y (button 2) = jump
    };
    const pad8BitDo = {
      index: 7, connected: true, mapping: '', // Sparse slot index 7!
      id: '8BitDo Ultimate 2 Wireless (Vendor: 2dc8 Product: 6012)',
      axes: [0.75, 0, 0, 0, -1, 0, -1, -1], // Right on main stick
      buttons: mkButtons(16, { 0: 1, 9: 1 }), // 8BitDo HID A=0 (attack), RT=9 (shield, NOT pause!)
    };
    mockPads = [padXbox, null, padSony, null, null, padSwitch, null, pad8BitDo];
    const frames4 = im4.poll(4, true, [0, 1, 2, 3]);
    assert.equal(frames4.length, 4, 'Expected 4 polled input frames');
    assert.ok(frames4[0].moveX > 0.7 && frames4[0].cStickX < -0.6 && frames4[0].attackPressed,
      `P1 Xbox custom rebind failed: ${JSON.stringify(frames4[0])}`);
    assert.ok(frames4[1].moveX < -0.6 && frames4[1].attackPressed && !frames4[1].shield,
      `P2 DualSense HID auto-detect failed under P1 custom overrides: ${JSON.stringify(frames4[1])}`);
    assert.ok(frames4[2].moveY > 0.5 && frames4[2].attackPressed && frames4[2].jumpPressed,
      `P3 Switch Pro auto-detect failed under P1 custom overrides: ${JSON.stringify(frames4[2])}`);
    assert.ok(frames4[3].moveX > 0.5 && frames4[3].attackPressed && frames4[3].shield && !frames4[3].pausePressed,
      `P4 8BitDo HID auto-detect failed: ${JSON.stringify(frames4[3])}`);

    // 2) Human-port routing when P2 is CPU and P3 is Human with only 2 controllers connected
    mockPads = [
      { index: 0, connected: true, mapping: 'standard', id: 'Xbox P1', axes: [0.9, 0, 0, 0], buttons: mkButtons(16, {}) },
      { index: 1, connected: true, mapping: 'standard', id: 'Xbox P2', axes: [-0.9, 0, 0, 0], buttons: mkButtons(16, { 0: 1, 9: 1 }) },
    ];
    const imRoute = new InputManager();
    const routed = imRoute.poll(3, true, [0, 2]); // P1=Human, P2=CPU, P3=Human
    assert.ok(routed[0].moveX > 0.7, 'P1 must keep Pad 1');
    assert.equal(routed[1].moveX, 0, 'CPU P2 must not receive Pad 2 input');
    assert.equal(routed[1].pausePressed, false, 'CPU P2 must not emit pausePressed');
    assert.ok(routed[2].moveX < -0.7 && routed[2].attackPressed && routed[2].pausePressed,
      `Human P3 must receive Pad 2 when P2 is CPU: ${JSON.stringify(routed[2])}`);
    // In 1P vs CPU (activeHumanPorts = [0]), idle Pad 2 pressing Start must NOT leak pausePressed to P2!
    const routed1p = imRoute.poll(2, false, [0]);
    assert.equal(routed1p[1].pausePressed, false, 'Unassigned Pad 2 must not pause a 1P vs CPU or Online match');

    // 3) pollMenu() per-pad edge isolation: Pad 1 holding Confirm must NOT swallow Pad 2 pressing Confirm!
    const imMenu = new InputManager();
    mockPads = [
      { index: 0, connected: true, mapping: 'standard', id: 'Pad 1', axes: [0, 0, 0, 0], buttons: mkButtons(16, { 0: 1 }) },
      { index: 1, connected: true, mapping: 'standard', id: 'Pad 2', axes: [0, 0, 0, 0], buttons: mkButtons(16, {}) },
    ];
    const m1 = imMenu.pollMenu();
    assert.equal(m1.confirm, true, 'Pad 1 initial Confirm edge must fire');
    assert.equal(m1.sourcePort, 0, 'Pad 1 must be reported as sourcePort 0');
    // Pad 1 STILL holds Confirm while Pad 2 now presses Confirm
    mockPads = [
      { index: 0, connected: true, mapping: 'standard', id: 'Pad 1', axes: [0, 0, 0, 0], buttons: mkButtons(16, { 0: 1 }) },
      { index: 1, connected: true, mapping: 'standard', id: 'Pad 2', axes: [0, 0, 0, 0], buttons: mkButtons(16, { 0: 1 }) },
    ];
    const m2 = imMenu.pollMenu();
    assert.equal(m2.confirm, true, 'Pad 2 Confirm edge must NOT be swallowed while Pad 1 holds Confirm');
    assert.equal(m2.sourcePort, 1, 'Pad 2 must be reported as sourcePort 1');
    assert.equal(m2.perPort[0].confirm, false, 'Held Pad 1 must not re-fire Confirm');
    assert.equal(m2.perPort[1].confirm, true, 'Fresh Pad 2 press must fire on perPort[1]');

    // 4) Hot-plug disconnect + reconnect mid-match must not emit phantom pause/attack edges when gamepadconnected fires
    imMenu.setMenuMode(false);
    mockPads = [
      { index: 0, connected: true, mapping: 'standard', id: 'Pad 1', axes: [0, 0, 0, 0], buttons: mkButtons(16, {}) },
      { index: 3, connected: true, mapping: 'standard', id: 'Pad 2 Hotplug', axes: [0, 0, 0, 0], buttons: mkButtons(16, { 0: 1, 9: 1 }) },
    ];
    imMenu.onGamepadEvent({ type: 'gamepadconnected', gamepad: mockPads[1] });
    const hotPoll = imMenu.poll(2, true, [0, 1]);
    assert.equal(hotPoll[1].pausePressed, false, 'Mid-match hot-plug waking with Start must not fire phantom pause');
    assert.equal(hotPoll[1].attackPressed, false, 'Mid-match hot-plug waking with A must not fire phantom attack');
    // Release and press again -> real press works immediately
    mockPads[1].buttons = mkButtons(16, {});
    imMenu.poll(2, true, [0, 1]);
    mockPads[1].buttons = mkButtons(16, { 0: 1 });
    const realPoll = imMenu.poll(2, true, [0, 1]);
    assert.equal(realPoll[1].attackPressed, true, 'After releasing wake-up button, real attack press must fire');
    // 5) Mayflash GameCube Adapter HID mapping (A=1, B=2, X=0, Y=3, Z=7, L=4, R=5, Start=9)
    const imGc = new InputManager();
    mockPads = [{
      index: 0, connected: true, mapping: '',
      id: 'Mayflash GameCube Controller Adapter (Vendor: 0079 Product: 1844)',
      axes: [0.85, 0, 0, 0, -1, -1],
      buttons: mkButtons(16, { 1: 1, 7: 1, 4: 1 }),
    }];
    const gcPoll = imGc.poll(1, false, [0])[0];
    assert.ok(gcPoll.moveX > 0.7 && gcPoll.attackPressed && gcPoll.grabPressed && gcPoll.shield,
      `Mayflash GameCube HID mapping failed: ${JSON.stringify(gcPoll)}`);

    // 6) Per-controller haptic rumble safety (fires on vibrationActuator, no-ops cleanly when absent)
    let rumbleCalls = 0;
    mockPads = [{
      index: 0, connected: true, mapping: 'standard', id: 'Xbox Rumble Test',
      axes: [0, 0, 0, 0], buttons: mkButtons(16, {}),
      vibrationActuator: { type: 'dual-rumble', playEffect: () => { rumbleCalls++; return Promise.resolve('complete'); } },
    }];
    imGc.poll(1, false, [0]);
    assert.equal(imGc.rumblePort(0, { weak: 0.4, strong: 0.8, durationMs: 90 }), true, 'rumblePort must invoke dual-rumble actuator');
    assert.equal(rumbleCalls, 1, 'Expected 1 vibrationActuator.playEffect call');
    assert.equal(imGc.rumblePort(3, { weak: 0.4, strong: 0.8, durationMs: 90 }), false, 'rumblePort on unconnected slot must safely return false');

    console.log('PASS: 8BitDo HID, DualSense 054c, Mayflash GC, 4P mixed controllers, rumble, sparse slots, menu isolation & hot-plug validated');
  } finally {
    if (origNav) Object.defineProperty(globalThis, 'navigator', origNav);
    else delete globalThis.navigator;
  }

  // SSBM core mechanics & character-specific tech probes (Crouch Cancel, Jab Reset, Parry, Float Cancel, Needles, Dancing Blade)
  {
    const mkDuel = (f0, f1) => {
      const m = createMatch({
        mode: MODE.VS_STOCK, stageId: 'final-obligation', stocks: 4, seed: 2026,
        players: [
          { port: 0, fighterId: f0, paletteIndex: 0, isCpu: false, name: 'P1' },
          { port: 1, fighterId: f1, paletteIndex: 0, isCpu: false, name: 'P2' },
        ],
      });
      m.status = 'playing'; m.introTimer = 0;
      m.fighters[0].x = -26; m.fighters[0].y = 0; m.fighters[0].grounded = true; m.fighters[0].facing = 1;
      m.fighters[1].x = 26; m.fighters[1].y = 0; m.fighters[1].grounded = true; m.fighters[1].facing = -1;
      return m;
    };

    // Crouch Cancel reduces knockback compared to standing
    const runHit = (crouch) => {
      const m = mkDuel('garth', 'faux');
      m.fighters[1].percent = 25;
      if (crouch) m.fighters[1].state = STATE.CROUCH;
      for (let t = 0; t < 20; t++) {
        const i0 = createEmptyInput();
        const i1 = createEmptyInput();
        if (t === 0) { i0.moveX = 0.5; i0.attack = i0.attackPressed = true; }
        if (crouch) i1.moveY = -0.9;
        stepMatch(m, [i0, i1]);
        const hitEv = m.events.find((e) => e.type === 'hit');
        if (hitEv) return hitEv.kb;
      }
      return 0;
    };
    const kbStand = runHit(false);
    const kbCrouch = runHit(true);
    assert.ok(kbStand > 0 && kbCrouch > 0 && kbCrouch < kbStand * 0.85,
      `Crouch Cancel should reduce knockback (stand=${kbStand.toFixed(2)}, crouch=${kbCrouch.toFixed(2)})`);

    // Knockdown -> Jab Reset pops opponent up
    const mJr = mkDuel('faux', 'garth');
    mJr.fighters[1].state = STATE.KNOCKDOWN;
    mJr.fighters[1].stateFrame = 12;
    let sawJabReset = false;
    for (let t = 0; t < 16; t++) {
      const i0 = createEmptyInput();
      if (t === 0) { i0.attack = i0.attackPressed = true; }
      stepMatch(mJr, [i0, createEmptyInput()]);
      if (mJr.events.some((e) => e.type === 'tech' && e.tech === 'JAB RESET')) sawJabReset = true;
    }
    assert.ok(sawJabReset, 'Weak jab on knocked-down opponent must trigger JAB RESET');

    // Broshee Egg Shield frame 1-6 Parry negates damage & grants armor/parry event
    const mParry = mkDuel('garth', 'broshee');
    mParry.fighters[0].x = -24; mParry.fighters[1].x = 24;
    let sawParry = false;
    for (let t = 0; t < 16; t++) {
      const i0 = createEmptyInput();
      const i1 = createEmptyInput();
      if (t === 0) { i0.attack = i0.attackPressed = true; }
      if (t === 2) { i1.shield = i1.shieldPressed = true; }
      else if (t > 2) { i1.shield = true; }
      stepMatch(mParry, [i0, i1]);
      if (mParry.events.some((e) => e.type === 'tech' && e.tech === 'PARRY')) sawParry = true;
    }
    assert.ok(sawParry, 'Broshee early shield activation must trigger PARRY');

    // Screech Float Cancel lands with low lag and emits FLOAT CANCEL tech
    const mFc = mkDuel('screech', 'faux');
    mFc.fighters[0].x = -80; mFc.fighters[0].y = 16; mFc.fighters[0].grounded = false;
    mFc.fighters[0].floating = true; mFc.fighters[0].floatFrames = 40;
    let sawFloatCancel = false;
    for (let t = 0; t < 25; t++) {
      const i0 = createEmptyInput();
      if (t === 0) { i0.cStickX = 1; i0.jump = true; }
      stepMatch(mFc, [i0, createEmptyInput()]);
      if (mFc.events.some((e) => e.type === 'tech' && e.tech === 'FLOAT CANCEL')) sawFloatCancel = true;
    }
    assert.ok(sawFloatCancel, 'Screech landing during float aerial must trigger FLOAT CANCEL');

    // Despot DLC: Sadaam's WMD Side-B announces its roll, Spider Hole counters, Khomeini's "Nothing." shrugs off a hit
    const wmdLabels = new Set();
    for (let seed = 0; seed < 24 && wmdLabels.size < 3; seed++) {
      const mW = mkDuel('sadaam-insane', 'faux');
      mW.rng = ((mW.rng ?? 0) + seed * 7919) >>> 0;
      if (seed) for (let s = 0; s < seed; s++) stepMatch(mW, [createEmptyInput(), createEmptyInput()]);
      for (let t = 0; t < 8; t++) {
        const i0 = createEmptyInput();
        if (t === 0) { i0.moveX = 0.9; i0.special = i0.specialPressed = true; }
        stepMatch(mW, [i0, createEmptyInput()]);
        for (const e of mW.events) if (e.type === 'judge') wmdLabels.add(e.label);
      }
    }
    assert.ok(wmdLabels.size >= 1 && [...wmdLabels].every((l) => /^WMD: /.test(l)),
      `Sadaam WMD Side-B must announce a WMD roll (got ${[...wmdLabels].join(', ')})`);

    const mHole = mkDuel('faux', 'sadaam-insane');
    let holeCountered = false;
    for (let t = 0; t < 30; t++) {
      const i0 = createEmptyInput(), i1 = createEmptyInput();
      if (t === 0) { i1.moveY = -0.9; i1.special = i1.specialPressed = true; }
      if (t === 6) { i0.attack = i0.attackPressed = true; }
      stepMatch(mHole, [i0, i1]);
      if (mHole.fighters[1].counterTriggered) holeCountered = true;
    }
    assert.ok(holeCountered && mHole.fighters[1].percent === 0, 'Sadaam Spider Hole must counter a jab without taking damage');

    // Atticus fires a cassette at a second Atticus; the target either stands still or uses "Nothing." stone armor.
    const cassetteDuel = (useStone) => {
      const m = mkDuel('atticus-khomeini', 'atticus-khomeini');
      m.fighters[0].x = -110; m.fighters[1].x = 110;
      let hitstun = false;
      for (let t = 0; t < 60; t++) {
        const i0 = createEmptyInput(), i1 = createEmptyInput();
        if (t === 0) i0.special = i0.specialPressed = true;
        if (useStone && t === 8) { i1.moveY = -0.9; i1.special = i1.specialPressed = true; }
        stepMatch(m, [i0, i1]);
        if (m.fighters[1].state === STATE.HITSTUN) hitstun = true;
      }
      return { hitstun, percent: m.fighters[1].percent };
    };
    const bare = cassetteDuel(false), stone = cassetteDuel(true);
    assert.ok(bare.hitstun && bare.percent > 0, `Mixtape From Paris must flinch an idle target (${JSON.stringify(bare)})`);
    assert.ok(!stone.hitstun && stone.percent > 0, `"Nothing." must take the cassette's damage without flinching (${JSON.stringify(stone)})`);
    console.log(`PASS: Despot DLC specials (${[...wmdLabels].join(' / ')}, Spider Hole counter, "Nothing." stone armor)`);

    // Shriek chargeable Needles store up to 6
    const mShriek = mkDuel('shriek', 'faux');
    mShriek.fighters[0].x = -120;
    for (let t = 0; t < 65; t++) {
      const i0 = createEmptyInput();
      i0.special = true;
      if (t === 0) i0.specialPressed = true;
      stepMatch(mShriek, [i0, createEmptyInput()]);
    }
    assert.ok((mShriek.fighters[0].needleCount || 0) >= 4,
      `Shriek holding Neutral-B should charge needles (got ${mShriek.fighters[0].needleCount})`);

    // Garth Dancing Blade multi-hit side-B chain
    const mDb = mkDuel('garth', 'faux');
    let maxDbStage = 0;
    for (let t = 0; t < 55; t++) {
      const i0 = createEmptyInput();
      if (t === 0 || t === 9 || t === 18) { i0.moveX = 0.85; i0.special = i0.specialPressed = true; }
      stepMatch(mDb, [i0, createEmptyInput()]);
      const st = mDb.fighters[0].moveData?.bladeStage || 0;
      if (st > maxDbStage) maxDbStage = st;
    }
    assert.ok(maxDbStage >= 2, `Garth Side-B should advance Dancing Blade chain (maxStage=${maxDbStage})`);

    // Round 2 SSBM mechanics: Waveland onto platform, Ground Tech Roll, Ledge-Hogging, Training CPU/DI & Frame Advantage
    const mWl = createMatch({
      mode: MODE.VS_STOCK, stageId: 'arguefield', stocks: 4, seed: 2027,
      players: [
        { port: 0, fighterId: 'faux', paletteIndex: 0, isCpu: false },
        { port: 1, fighterId: 'garth', paletteIndex: 0, isCpu: false },
      ],
    });
    mWl.status = 'playing'; mWl.introTimer = 0;
    const plat = mWl.platforms[0];
    mWl.fighters[0].x = plat.x + plat.w * 0.5;
    mWl.fighters[0].y = plat.y + 14;
    mWl.fighters[0].vy = -2;
    mWl.fighters[0].grounded = false;
    mWl.fighters[0].state = STATE.AIRBORNE;
    let sawWaveland = false;
    for (let t = 0; t < 18; t++) {
      const i0 = createEmptyInput();
      if (t === 0) { i0.moveX = 0.85; i0.moveY = -0.55; i0.shield = i0.shieldPressed = true; }
      stepMatch(mWl, [i0, createEmptyInput()]);
      if (mWl.events.some((e) => e.type === 'tech' && e.tech === 'WAVELAND')) sawWaveland = true;
    }
    assert.ok(sawWaveland, 'Diagonal airdodge onto a platform must trigger WAVELAND');

    // Ground Tech Roll in tumble
    const mTr = mkDuel('faux', 'garth');
    mTr.fighters[0].y = 14; mTr.fighters[0].vy = -6; mTr.fighters[0].grounded = false;
    mTr.fighters[0].state = STATE.TUMBLE; mTr.fighters[0].hitstun = 10;
    let sawTechRoll = false;
    for (let t = 0; t < 15; t++) {
      const i0 = createEmptyInput();
      if (t === 0) { i0.shield = i0.shieldPressed = true; i0.moveX = 0.9; }
      else { i0.moveX = 0.9; }
      stepMatch(mTr, [i0, createEmptyInput()]);
      if (mTr.events.some((e) => e.type === 'tech' && e.tech === 'TECH ROLL')) sawTechRoll = true;
    }
    assert.ok(sawTechRoll, 'Pressing Shield + horizontal stick before landing in tumble must trigger TECH ROLL');

    // Ledge-Hogging: second fighter cannot steal an occupied ledge
    const mLh = mkDuel('faux', 'garth');
    const deck = mLh.surfaces[0];
    mLh.fighters[0].x = deck.x - 6; mLh.fighters[0].y = deck.y - 6;
    mLh.fighters[0].vy = -2; mLh.fighters[0].grounded = false; mLh.fighters[0].state = STATE.AIRBORNE;
    stepMatch(mLh, [createEmptyInput(), createEmptyInput()]);
    assert.equal(mLh.fighters[0].state, STATE.LEDGE_HANG, 'P1 should grab left ledge');
    mLh.fighters[1].x = deck.x - 6; mLh.fighters[1].y = deck.y - 6;
    mLh.fighters[1].vy = -2; mLh.fighters[1].grounded = false; mLh.fighters[1].state = STATE.AIRBORNE;
    stepMatch(mLh, [createEmptyInput(), createEmptyInput()]);
    assert.notEqual(mLh.fighters[1].state, STATE.LEDGE_HANG, 'P2 must be denied an already occupied ledge (ledge-hogging)');

    // Training Lab CPU behavior ('shield' / 'crouch') + Frame Advantage telemetry
    const mTrain = createMatch({
      mode: MODE.TRAINING, stageId: 'final-obligation', stocks: 4, seed: 2028,
      players: [
        { port: 0, fighterId: 'faux', paletteIndex: 0, isCpu: false },
        { port: 1, fighterId: 'garth', paletteIndex: 0, isCpu: true, cpuLevel: 5 },
      ],
    });
    mTrain.status = 'playing'; mTrain.introTimer = 0;
    mTrain.trainingConfig = { cpuBehavior: 'shield', cpuDi: 'survival' };
    mTrain.fighters[0].x = -24; mTrain.fighters[0].y = 0; mTrain.fighters[0].grounded = true; mTrain.fighters[0].facing = 1;
    mTrain.fighters[1].x = 24; mTrain.fighters[1].y = 0; mTrain.fighters[1].grounded = true; mTrain.fighters[1].facing = -1;
    for (let t = 0; t < 16; t++) {
      const i0 = createEmptyInput();
      if (t === 3) { i0.attack = i0.attackPressed = true; }
      const i1 = computeCpuInput(mTrain, mTrain.fighters[1]);
      stepMatch(mTrain, [i0, i1]);
    }
    assert.ok(Number.isFinite(mTrain.fighters[0].lastFrameAdv),
      `Hitting shielding Training CPU must record finite lastFrameAdv (got ${mTrain.fighters[0].lastFrameAdv})`);

    // Round 3/4 mechanics: Grab Mash-Out, Z-Air Ledge Tether, and new 24-item effects
    const mMash = mkDuel('garth', 'faux');
    mMash.fighters[0].x = -20; mMash.fighters[1].x = 20;
    for (let t = 0; t < 10; t++) {
      const i0 = createEmptyInput();
      if (t === 0) { i0.grab = i0.grabPressed = true; }
      stepMatch(mMash, [i0, createEmptyInput()]);
      if (mMash.fighters[1].state === STATE.GRABBED) break;
    }
    assert.equal(mMash.fighters[1].state, STATE.GRABBED, 'P1 grab should capture P2');
    let sawMashOut = false;
    for (let t = 0; t < 50; t++) {
      const i1 = createEmptyInput();
      if (t % 2 === 0) { i1.attack = i1.attackPressed = true; i1.moveX = 1; }
      else { i1.jump = i1.jumpPressed = true; i1.moveX = -1; }
      stepMatch(mMash, [createEmptyInput(), i1]);
      if (mMash.events.some((e) => e.type === 'tech' && e.tech === 'MASH OUT')) { sawMashOut = true; break; }
    }
    assert.ok(sawMashOut, 'Rapidly mashing inputs while grabbed must trigger MASH OUT');

    // Z-Air Ledge Tether recovery (Zink offstage left pressing grab)
    const mTeth = mkDuel('zink', 'faux');
    const tDeck = mTeth.surfaces[0];
    mTeth.fighters[0].x = tDeck.x - 95;
    mTeth.fighters[0].y = tDeck.y - 45;
    mTeth.fighters[0].vy = -1;
    mTeth.fighters[0].grounded = false;
    mTeth.fighters[0].facing = 1;
    mTeth.fighters[0].state = STATE.AIRBORNE;
    let sawTether = false;
    for (let t = 0; t < 18; t++) {
      const i0 = createEmptyInput();
      if (t === 0) { i0.grab = i0.grabPressed = true; }
      stepMatch(mTeth, [i0, createEmptyInput()]);
      if (mTeth.events.some((e) => e.type === 'tether')) sawTether = true;
    }
    assert.ok(sawTether && mTeth.fighters[0].state === STATE.LEDGE_HANG,
      `Zink offstage grab should fire tether and snap to LEDGE_HANG (sawTether=${sawTether}, state=${mTeth.fighters[0].state})`);

    // New items: Metal Box, Bunny Ears, Star Wand projectile, Mr. Saturn Plush instant shield break, Freezie Cube freeze
    const mIt = mkDuel('bario', 'faux');
    mIt.fighters[0].x = -30; mIt.fighters[1].x = 42;
    spawnItemNow(mIt, 'metal_box', -30, 8);
    for (let t = 0; t < 10; t++) {
      const i0 = createEmptyInput();
      if (t === 2) { i0.attack = i0.attackPressed = true; }
      stepMatch(mIt, [i0, createEmptyInput()]);
    }
    assert.ok(mIt.fighters[0].metalFrames > 400, `Metal Box pickup must grant metalFrames (got ${mIt.fighters[0].metalFrames})`);

    spawnItemNow(mIt, 'bunny_ears', -30, 8);
    for (let t = 0; t < 10; t++) {
      const i0 = createEmptyInput();
      if (t === 2) { i0.attack = i0.attackPressed = true; }
      stepMatch(mIt, [i0, createEmptyInput()]);
    }
    assert.ok(mIt.fighters[0].bunnyFrames > 400, `Bunny Ears pickup must grant bunnyFrames (got ${mIt.fighters[0].bunnyFrames})`);

    const mWand = mkDuel('bario', 'faux');
    mWand.fighters[0].x = -60; mWand.fighters[1].x = 60;
    spawnItemNow(mWand, 'star_wand', -60, 8);
    let sawStarProj = false;
    for (let t = 0; t < 28; t++) {
      const i0 = createEmptyInput();
      if (t === 2) { i0.attack = i0.attackPressed = true; }
      if (t === 10) { i0.moveX = 1; i0.attack = i0.attackPressed = true; }
      stepMatch(mWand, [i0, createEmptyInput()]);
      if (mWand.projectiles.some((p) => p.style === 'star')) sawStarProj = true;
    }
    assert.ok(sawStarProj, 'Swinging Star Wand must fire a star projectile');

    const mSat = mkDuel('bario', 'faux');
    mSat.fighters[0].x = -40; mSat.fighters[1].x = 40;
    spawnItemNow(mSat, 'mr_saturn_plush', -40, 8);
    let sawShieldBreak = false;
    for (let t = 0; t < 35; t++) {
      const i0 = createEmptyInput();
      const i1 = createEmptyInput();
      if (t === 2) { i0.attack = i0.attackPressed = true; }
      if (t === 10) { i0.grab = i0.grabPressed = true; i0.moveX = 1; }
      i1.shield = true; if (t === 0) i1.shieldPressed = true;
      stepMatch(mSat, [i0, i1]);
      if (mSat.fighters[1].state === STATE.SHIELD_BREAK || mSat.events.some((e) => e.type === 'shieldBreak')) {
        sawShieldBreak = true; break;
      }
    }
    assert.ok(sawShieldBreak, 'Throwing Suspicious Potato Plush at shielding rival must trigger instant shield break');

    const mIce = mkDuel('bario', 'faux');
    mIce.fighters[0].x = -40; mIce.fighters[1].x = 40;
    spawnItemNow(mIce, 'freezie_cube', -40, 8);
    let sawFrozen = false;
    for (let t = 0; t < 30; t++) {
      const i0 = createEmptyInput();
      if (t === 2) { i0.attack = i0.attackPressed = true; }
      if (t === 10) { i0.grab = i0.grabPressed = true; i0.moveX = 1; }
      stepMatch(mIce, [i0, createEmptyInput()]);
      if (mIce.fighters[1].freezeFrames > 0) { sawFrozen = true; break; }
    }
    assert.ok(sawFrozen, 'Throwing Freezie Cube at rival must freeze them (freezeFrames > 0)');

    // Grounded Melee Clank (equal moves clank cleanly with 0 damage + rebound)
    const mClank = mkDuel('garth', 'garth');
    mClank.fighters[0].x = -38; mClank.fighters[1].x = 38;
    let sawClank = false;
    for (let t = 0; t < 16; t++) {
      const i0 = createEmptyInput();
      const i1 = createEmptyInput();
      if (t === 0) {
        i0.moveX = 0.6; i0.attack = i0.attackPressed = true;
        i1.moveX = -0.6; i1.attack = i1.attackPressed = true;
      }
      stepMatch(mClank, [i0, i1]);
      if (mClank.events.some((e) => e.type === 'clank')) { sawClank = true; break; }
    }
    assert.ok(sawClank && mClank.fighters[0].percent === 0 && mClank.fighters[1].percent === 0,
      `Equal grounded melee attacks must clank cleanly with 0 damage (sawClank=${sawClank}, p0=${mClank.fighters[0].percent}, p1=${mClank.fighters[1].percent})`);

    // Master Mitt cannot clank with regular fighter attacks (grounded Garth ftilt vs grounded Master Mitt dsmash)
    const mMittClank = createMatch({
      mode: MODE.CLASSIC, stageId: 'final-obligation', stocks: 3, seed: 2029,
      players: [
        { port: 0, fighterId: 'garth', paletteIndex: 0, isCpu: false, name: 'Garth' },
        { port: 1, fighterId: MASTER_MITT.id, paletteIndex: 0, isCpu: false, name: 'Master Mitt' },
      ],
    });
    mMittClank.status = 'playing'; mMittClank.introTimer = 0;
    mMittClank.fighters[0].x = -35; mMittClank.fighters[0].y = 0; mMittClank.fighters[0].grounded = true;
    mMittClank.fighters[0].onPlatformId = 'main'; mMittClank.fighters[0].state = STATE.IDLE; mMittClank.fighters[0].facing = 1;
    mMittClank.fighters[1].x = 35; mMittClank.fighters[1].y = 0; mMittClank.fighters[1].grounded = true;
    mMittClank.fighters[1].onPlatformId = 'main'; mMittClank.fighters[1].state = STATE.IDLE; mMittClank.fighters[1].facing = -1;
    let sawMittClank = false;
    let sawMittHit = false;
    for (let t = 0; t < 32; t++) {
      const i0 = createEmptyInput();
      const i1 = createEmptyInput();
      if (t === 0) { i1.cStickY = -1; } // Master Mitt dsmash (startup 25 -> active on t=24, damage 12)
      if (t === 18) { i0.moveX = 0.6; i0.attack = i0.attackPressed = true; } // Garth ftilt (startup 7 -> active on t=24, damage 11)
      stepMatch(mMittClank, [i0, i1]);
      if (mMittClank.events.some((e) => e.type === 'clank')) sawMittClank = true;
      if (mMittClank.events.some((e) => e.type === 'hit')) sawMittHit = true;
    }
    assert.equal(sawMittClank, false, 'Master Mitt must never clank with regular fighter attacks');
    assert.ok(sawMittHit, 'Overlapping Garth ftilt vs Master Mitt dsmash must trade/land hits instead of clanking');

    // Move weight tiers: light jab vs heavy/colossal fsmash emit distinct weightTier & hitlag
    const mLight = mkDuel('faux', 'bario');
    mLight.fighters[0].x = -24; mLight.fighters[1].x = 24;
    let lightEv = null;
    for (let t = 0; t < 12 && !lightEv; t++) {
      const i0 = createEmptyInput();
      if (t === 0) { i0.attack = i0.attackPressed = true; }
      stepMatch(mLight, [i0, createEmptyInput()]);
      lightEv = mLight.events.find((e) => e.type === 'hit');
    }
    const mHeavy = mkDuel('dadondorf', 'spitzu');
    mHeavy.fighters[0].x = -26; mHeavy.fighters[1].x = 26; mHeavy.fighters[1].percent = 95;
    let heavyEv = null;
    for (let t = 0; t < 24 && !heavyEv; t++) {
      const i0 = createEmptyInput();
      if (t === 0) { i0.cStickX = 1; }
      stepMatch(mHeavy, [i0, createEmptyInput()]);
      heavyEv = mHeavy.events.find((e) => e.type === 'hit');
    }
    assert.equal(lightEv?.weightTier, 'light', `Faux jab at 0% must be light weightTier (got ${lightEv?.weightTier})`);
    assert.ok(heavyEv && (heavyEv.weightTier === 'heavy' || heavyEv.weightTier === 'colossal'),
      `Dadondorf fsmash on 95% Spitzu must be heavy/colossal (got ${heavyEv?.weightTier})`);
    assert.ok(heavyEv.hitlag > lightEv.hitlag,
      `Heavy/colossal hit must have greater hitlag than light jab (${heavyEv.hitlag} vs ${lightEv.hitlag})`);
    assert.equal(mHeavy.dramaticFinish, null, 'Mid-match colossal hit must never trigger dramaticFinish');
    assert.equal(mHeavy.slowMoFrames, 0, 'Mid-match colossal hit must never set match-ending slowMoFrames');
    for (let drain = 0; drain < 12 && mHeavy.impactSlowMoFrames > 0; drain++) {
      stepMatch(mHeavy, [createEmptyInput(), createEmptyInput()]);
    }
    assert.equal(mHeavy.impactSlowMoFrames, 0, 'Mid-match colossal impactSlowMoFrames must drain back to 0 cleanly');

    // True Spike (Falcon't dair) sets meteorTrueSpike and cannot be meteor-canceled after 8 frames
    const mSpike = mkDuel('falcont', 'bario');
    mSpike.fighters[0].x = 0; mSpike.fighters[0].y = 140; mSpike.fighters[0].grounded = false; mSpike.fighters[0].state = STATE.AIRBORNE;
    mSpike.fighters[1].x = 0; mSpike.fighters[1].y = 112; mSpike.fighters[1].grounded = false; mSpike.fighters[1].state = STATE.AIRBORNE;
    mSpike.fighters[1].percent = 70;
    let spikeHitFrame = -1;
    let meteorCanceled = false;
    for (let t = 0; t < 30; t++) {
      const i0 = createEmptyInput();
      const i1 = createEmptyInput();
      if (t === 0) { i0.cStickY = -1; }
      if (spikeHitFrame >= 0 && t >= spikeHitFrame + 10) { i1.jump = i1.jumpPressed = true; }
      stepMatch(mSpike, [i0, i1]);
      if (spikeHitFrame < 0 && mSpike.events.some((e) => e.type === 'hit' && e.trueSpike)) spikeHitFrame = t;
      if (mSpike.events.some((e) => e.type === 'meteorCancel')) meteorCanceled = true;
    }
    assert.ok(spikeHitFrame >= 0 && !meteorCanceled,
      `Falcon't dair must land as trueSpike and deny meteor cancel (hitFrame=${spikeHitFrame}, canceled=${meteorCanceled})`);

    console.log('PASS: SSBM mechanics, Move Weights, Clank, True Spike & Round 3/4 items validated');
  }

  // Master Mitt 380 HP, Phase 2 transition, and multi-attack tells
  const bossMatch = createMatch({
    mode: MODE.CLASSIC,
    stageId: 'final-obligation',
    stocks: 3,
    seed: 777,
    players: [
      { port: 0, fighterId: 'bario', paletteIndex: 0, isCpu: true, cpuLevel: 7, name: 'Bario' },
      { port: 1, fighterId: MASTER_MITT.id, paletteIndex: 0, isCpu: true, cpuLevel: 8, name: 'Master Mitt' },
    ],
  });
  bossMatch.status = 'playing';
  bossMatch.introTimer = 0;
  assert.equal(bossMatch.fighters[1].bossMaxHp, 380, 'Master Mitt must have 380 max HP');
  const seenTells = new Set();
  let sawPhase2 = false;
  for (let i = 0; i < 1200 && bossMatch.status !== 'ended'; i++) {
    if (i === 500) bossMatch.fighters[1].bossHp = Math.min(bossMatch.fighters[1].bossHp, 175);
    stepMatch(bossMatch, bossMatch.fighters.map((f) => computeCpuInput(bossMatch, f)));
    if (bossMatch.fighters[1].bossTell) seenTells.add(bossMatch.fighters[1].bossTell);
    for (const e of bossMatch.events) {
      if (e.type === 'bossTell' && e.tell) seenTells.add(e.tell);
      if (e.type === 'bossPhase' && e.phase === 2) sawPhase2 = true;
    }
  }
  assert.ok(sawPhase2 || bossMatch.fighters[1].bossPhase === 2, 'Master Mitt must enter Phase 2 below half HP');
  assert.ok(seenTells.size >= 4, `Expected Master Mitt to use diverse attacks (got ${[...seenTells].join(', ')})`);

  // AI Ladder monotonicity check (Lv7 > Lv5, Lv9 > Lv7) + all 28/28 Lv9 Lowrule cave reconnect with 0 SDs
  for (const [lo, hi] of [[5, 7], [7, 9]]) {
    let advSum = 0;
    for (let i = 0; i < 8; i++) {
      const swap = i % 2 === 1;
      const lm = createMatch({
        mode: MODE.VS_STOCK, stageId: 'final-obligation', stocks: 4, seed: 500 + lo * 40 + i * 29,
        players: [
          { port: 0, fighterId: 'faux', isCpu: true, cpuLevel: swap ? lo : hi },
          { port: 1, fighterId: 'faux', isCpu: true, cpuLevel: swap ? hi : lo },
        ],
      });
      lm.status = 'playing'; lm.introTimer = 0;
      for (let t = 0; t < 2400 && lm.status !== 'ended'; t++) {
        stepMatch(lm, lm.fighters.map((f) => computeCpuInput(lm, f)));
      }
      const fHi = lm.fighters[swap ? 1 : 0];
      const fLo = lm.fighters[swap ? 0 : 1];
      advSum += (fHi.damageDealt - fLo.damageDealt) + 90 * ((fHi.kos - fHi.falls) - (fLo.kos - fLo.falls));
    }
    assert.ok(advSum > 0, `Expected Lv${hi} to outperform Lv${lo} on Faux mirrors (meanAdv=${(advSum / 8).toFixed(1)})`);
  }
  for (const def of ROSTER) {
    const cm = createMatch({
      mode: MODE.VS_STOCK, stageId: 'lowrule-temple', stocks: 3,
      players: [
        { port: 0, fighterId: def.id, isCpu: true, cpuLevel: 9 },
        { port: 1, fighterId: 'faux', isCpu: false },
      ],
    });
    cm.status = 'playing'; cm.introTimer = 0;
    const cf = cm.fighters[0]; const co = cm.fighters[1];
    cf.x = 0; cf.y = -225; cf.grounded = true; cf.onPlatformId = cm.surfaces.find((s) => s.y === -225)?.id;
    co.x = 460; co.y = 132; co.grounded = true;
    let rejoined = false;
    for (let t = 0; t < 480; t++) {
      stepMatch(cm, [computeCpuInput(cm, cf), createEmptyInput()]);
      assert.equal(cf.falls, 0, `Lv9 ${def.id} self-destructed escaping Lowrule Temple cave at t=${t}`);
      if (cf.y >= 100 && cf.x >= 240) { rejoined = true; break; }
    }
    assert.ok(rejoined, `Lv9 ${def.id} failed to rejoin upper-right terrace from Lowrule Temple cave within 8s`);
  }
  console.log(`PASS: Home-Run Derby, Master Mitt (380 HP, Phase 2, ${seenTells.size} tells), AI Ladder & 28/28 Lowrule cave validated`);

  await runKeyboardCueUnitTests();
  await runRebindUnitTests();
  await runHostStallUnitTests();
  await runSaveRetryUnitTests();
  await runReliabilityWave2UnitTests();
  await runWave6UnitTests();
  await runSiteMetadataAndSecurityUnitTests();
  await runVercelAnalyticsUnitTests();
  await runMoreGamesCrossPromoUnitTests();
  // Last, so the existing save tests keep their timing (the bridge's save timer is unref'd in Node).
  await runLateCloudLoadUnitTests();
  await runStarKoEndUnitTests();
}

async function runSiteMetadataAndSecurityUnitTests() {
  const { GAME_VERSION } = await import('../web/js/constants.js');
  const webDir = path.join(ROOT, 'web');
  const indexHtml = fs.readFileSync(path.join(webDir, 'index.html'), 'utf8');
  const supportHtml = fs.readFileSync(path.join(webDir, 'support.html'), 'utf8');
  const privacyHtml = fs.readFileSync(path.join(webDir, 'privacy.html'), 'utf8');
  const termsHtml = fs.readFileSync(path.join(webDir, 'terms.html'), 'utf8');
  const robotsTxt = fs.readFileSync(path.join(webDir, 'robots.txt'), 'utf8');
  const sitemapXml = fs.readFileSync(path.join(webDir, 'sitemap.xml'), 'utf8');
  const notFoundHtml = fs.readFileSync(path.join(webDir, '404.html'), 'utf8');
  const vercelJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'vercel.json'), 'utf8'));
  const dependabotYml = fs.readFileSync(path.join(ROOT, '.github', 'dependabot.yml'), 'utf8');

  assert.ok(robotsTxt.includes('Sitemap: https://bizarro-melee.vercel.app/sitemap.xml'), 'robots.txt must declare sitemap URL');
  const expectedSitemapLocs = [
    'https://bizarro-melee.vercel.app/',
    'https://bizarro-melee.vercel.app/support.html',
    'https://bizarro-melee.vercel.app/privacy.html',
    'https://bizarro-melee.vercel.app/terms.html',
  ];
  for (const loc of expectedSitemapLocs) {
    const escapedLoc = loc.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    assert.match(
      sitemapXml,
      new RegExp(`<url>\\s*<loc>${escapedLoc}</loc>\\s*<lastmod>\\d{4}-\\d{2}-\\d{2}</lastmod>\\s*</url>`),
      `sitemap.xml missing <loc> + YYYY-MM-DD <lastmod> entry for ${loc}`
    );
  }
  assert.ok(notFoundHtml.includes('<meta name="robots" content="noindex, nofollow">'), 'web/404.html missing noindex, nofollow robots meta');
  assert.ok(notFoundHtml.includes('<meta name="color-scheme" content="dark">'), 'web/404.html missing color-scheme meta');
  assert.ok(notFoundHtml.includes('href="/"'), 'web/404.html must use root-relative links');

  const ogCardPath = path.join(webDir, 'assets', 'og-card.png');
  assert.ok(fs.existsSync(ogCardPath), 'web/assets/og-card.png must exist');
  const ogCardBuf = fs.readFileSync(ogCardPath);
  const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.ok(ogCardBuf.length >= 24 && ogCardBuf.subarray(0, 8).equals(PNG_SIG), 'web/assets/og-card.png must be a valid PNG');
  assert.equal(ogCardBuf.subarray(12, 16).toString('ascii'), 'IHDR', 'web/assets/og-card.png missing PNG IHDR chunk');
  assert.equal(ogCardBuf.readUInt32BE(16), 1200, 'web/assets/og-card.png width must be 1200');
  assert.equal(ogCardBuf.readUInt32BE(20), 630, 'web/assets/og-card.png height must be 630');

  const ogCardUrl = 'https://bizarro-melee.vercel.app/assets/og-card.png';
  for (const [name, html, canonical] of [
    ['index.html', indexHtml, 'https://bizarro-melee.vercel.app/'],
    ['support.html', supportHtml, 'https://bizarro-melee.vercel.app/support.html'],
    ['privacy.html', privacyHtml, 'https://bizarro-melee.vercel.app/privacy.html'],
    ['terms.html', termsHtml, 'https://bizarro-melee.vercel.app/terms.html'],
  ]) {
    assert.ok(html.includes('<meta name="color-scheme" content="dark">'), `${name} missing color-scheme meta`);
    assert.ok(html.includes(`<link rel="canonical" href="${canonical}">`), `${name} missing canonical ${canonical}`);
    assert.ok(html.includes(`<meta property="og:image" content="${ogCardUrl}">`), `${name} missing 1200x630 og:image URL`);
    assert.ok(html.includes('<meta property="og:image:type" content="image/png">'), `${name} missing og:image:type image/png`);
    assert.ok(html.includes('<meta property="og:image:width" content="1200">'), `${name} missing og:image:width 1200`);
    assert.ok(html.includes('<meta property="og:image:height" content="630">'), `${name} missing og:image:height 630`);
    assert.ok(html.includes('property="og:image:alt"'), `${name} missing og:image:alt`);
    assert.ok(html.includes('<meta name="twitter:card" content="summary_large_image">'), `${name} missing twitter:card summary_large_image`);
    assert.ok(html.includes(`<meta name="twitter:image" content="${ogCardUrl}">`), `${name} missing 1200x630 twitter:image URL`);
    assert.ok(html.includes('name="twitter:image:alt"'), `${name} missing twitter:image:alt`);
  }

  const ldMatch = indexHtml.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
  assert.ok(ldMatch, 'web/index.html missing application/ld+json structured data');
  const ldJson = JSON.parse(ldMatch[1]);
  assert.equal(ldJson['@type'], 'VideoGame', 'JSON-LD @type must be VideoGame');
  assert.match(GAME_VERSION, /^\d+\.\d+\.\d+$/, 'GAME_VERSION must be a valid semver string');
  assert.equal(ldJson.softwareVersion, GAME_VERSION, 'JSON-LD softwareVersion must match GAME_VERSION');
  assert.equal(ldJson.url, 'https://bizarro-melee.vercel.app/', 'JSON-LD url must match canonical');
  assert.equal(ldJson.image, ogCardUrl, 'JSON-LD image must match 1200x630 og-card.png');
  assert.equal(ldJson.isAccessibleForFree, true, 'JSON-LD must mark game as free');
  assert.equal(ldJson.offers?.price, '0', 'JSON-LD offer price must be 0');

  const globalRule = (vercelJson.headers || []).find((r) => r.source === '/(.*)');
  assert.ok(globalRule && Array.isArray(globalRule.headers), 'vercel.json missing /(.*) security headers rule');
  const headerKeys = new Set(globalRule.headers.map((h) => h.key));
  for (const key of ['X-Content-Type-Options', 'Referrer-Policy', 'X-Frame-Options', 'Permissions-Policy', 'Content-Security-Policy']) {
    assert.ok(headerKeys.has(key), `vercel.json missing security header ${key}`);
  }
  const notFoundHeaderRule = (vercelJson.headers || []).find((r) => r.source === '/404.html');
  assert.ok(
    notFoundHeaderRule && (notFoundHeaderRule.headers || []).some((h) => h.key === 'X-Robots-Tag' && /noindex/i.test(h.value)),
    'vercel.json missing X-Robots-Tag noindex header rule for /404.html'
  );

  assert.ok(dependabotYml.includes('package-ecosystem: "github-actions"'), '.github/dependabot.yml must monitor github-actions');
  console.log('PASS: SEO metadata, JSON-LD VideoGame schema, Vercel security headers, and Dependabot config validated');
}

async function runVercelAnalyticsUnitTests() {
  const webDir = path.join(ROOT, 'web');
  const loaderPath = path.join(webDir, 'vercel-analytics.js');
  assert.ok(fs.existsSync(loaderPath), 'web/vercel-analytics.js must exist');
  const loaderSource = fs.readFileSync(loaderPath, 'utf8');

  // 1. Public web HTML pages link /vercel-analytics.js; privacy policy discloses cookieless analytics; CSP allows same-origin insights.
  for (const name of ['index.html', 'support.html', 'privacy.html', 'terms.html', '404.html']) {
    const html = fs.readFileSync(path.join(webDir, name), 'utf8');
    assert.ok(
      html.includes('<script defer src="/vercel-analytics.js"></script>'),
      `web/${name} must link deferred /vercel-analytics.js loader`
    );
  }
  const privacyHtml = fs.readFileSync(path.join(webDir, 'privacy.html'), 'utf8');
  assert.match(privacyHtml, /cookieless Vercel Web Analytics/i, 'web/privacy.html must disclose cookieless Vercel Web Analytics');
  assert.match(privacyHtml, /tracking-free/i, 'web/privacy.html must confirm offline/dpad builds remain tracking-free');

  const vercelJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'vercel.json'), 'utf8'));
  const globalRule = (vercelJson.headers || []).find((r) => r.source === '/(.*)');
  const cspHeader = (globalRule?.headers || []).find((h) => h.key === 'Content-Security-Policy')?.value || '';
  assert.match(cspHeader, /script-src[^;]*'self'/, 'CSP script-src must allow same-origin /_vercel/insights/script.js');
  assert.match(cspHeader, /connect-src[^;]*'self'/, 'CSP connect-src must allow same-origin /_vercel/insights/* beacons');
  const insightsCacheRule = (vercelJson.headers || []).find(
    (r) => typeof r.source === 'string' && r.source.includes('_vercel/insights') &&
      (r.headers || []).some((h) => h.key.toLowerCase() === 'cache-control' && /immutable/i.test(h.value))
  );
  assert.equal(insightsCacheRule, undefined, 'vercel.json must not set immutable cache headers on /_vercel/insights/*');

  // 2. Runtime gating behavior across allowed and blocked environments.
  function runLoaderInEnv({
    url = 'https://bizarro-melee.vercel.app/',
    onLine = true,
    embedded = false,
    crossOriginTopThrows = false,
    globals = {},
    dataset = {},
    existingInsightsScript = false,
  } = {}) {
    const parsed = new URL(url);
    const appended = [];
    const doc = {
      documentElement: { dataset, appendChild: (el) => appended.push(el) },
      head: { appendChild: (el) => appended.push(el) },
      body: { appendChild: (el) => appended.push(el) },
      createElement: (tag) => ({ tagName: tag.toUpperCase(), defer: false, src: '' }),
      querySelector: (sel) => {
        if (sel === 'script[src="/_vercel/insights/script.js"]') {
          if (existingInsightsScript || appended.some((el) => el.src === '/_vercel/insights/script.js')) {
            return { src: '/_vercel/insights/script.js' };
          }
        }
        return null;
      },
    };
    const win = {
      location: { protocol: parsed.protocol, hostname: parsed.hostname, href: parsed.href },
      ...globals,
    };
    win.self = win;
    if (crossOriginTopThrows) {
      Object.defineProperty(win, 'top', {
        get() {
          throw new Error('SecurityError: Blocked a frame with origin');
        },
      });
    } else {
      win.top = embedded ? {} : win;
    }
    const nav = { onLine };
    const ctx = vm.createContext({ window: win, document: doc, navigator: nav });
    vm.runInContext(loaderSource, ctx, { filename: 'web/vercel-analytics.js' });
    return { appended, win };
  }

  // Allowed public Vercel origins
  for (const allowedUrl of [
    'https://bizarro-melee.vercel.app/',
    'https://bizarro-melee.vercel.app/privacy.html',
    'https://bizarro-melee-git-main-aryas-projects.vercel.app/',
  ]) {
    const res = runLoaderInEnv({ url: allowedUrl });
    assert.equal(res.appended.length, 1, `Expected analytics script injection for ${allowedUrl}`);
    assert.equal(res.appended[0].src, '/_vercel/insights/script.js');
    assert.equal(res.appended[0].defer, true);
    assert.equal(typeof res.win.va, 'function', `Expected window.va queue init for ${allowedUrl}`);
  }

  // Idempotent when script is already present
  const dupRes = runLoaderInEnv({ url: 'https://bizarro-melee.vercel.app/', existingInsightsScript: true });
  assert.equal(dupRes.appended.length, 0, 'Loader must not inject duplicate /_vercel/insights/script.js tags');

  // Blocked protocols, hosts, offline, embedded, dpad, and native environments
  const blockedCases = [
    ['file: protocol', { url: 'file:///Users/player/bizarro-melee/web/index.html' }],
    ['insecure http:', { url: 'http://bizarro-melee.vercel.app/' }],
    ['http localhost', { url: 'http://localhost:4173/' }],
    ['https localhost', { url: 'https://localhost/' }],
    ['http 127.0.0.1', { url: 'http://127.0.0.1:4173/' }],
    ['https 127.0.0.1', { url: 'https://127.0.0.1/' }],
    ['ipv6 loopback', { url: 'https://[::1]/' }],
    ['0.0.0.0', { url: 'https://0.0.0.0/' }],
    ['.localhost subdomain', { url: 'https://bizarro.localhost/' }],
    ['.local host', { url: 'https://bizarro.local/' }],
    ['dpad.games host', { url: 'https://dpad.games/play/bizarro-melee' }],
    ['subdomain dpad.games host', { url: 'https://cdn.dpad.games/bizarro-melee/' }],
    ['bare vercel.app apex', { url: 'https://vercel.app/' }],
    ['lookalike suffix', { url: 'https://bizarro-melee.vercel.app.evil.com/' }],
    ['hyphenated lookalike', { url: 'https://evil-vercel.app/' }],
    ['offline navigator', { onLine: false }],
    ['embedded iframe', { embedded: true }],
    ['cross-origin iframe throws', { crossOriginTopThrows: true }],
    ['dpad global', { globals: { dpad: {} } }],
    ['Z2H legacy dpad global', { globals: { Z2H: {} } }],
    ['Capacitor native build', { globals: { Capacitor: {} } }],
    ['Cordova native build', { globals: { cordova: {} } }],
    ['ReactNativeWebView', { globals: { ReactNativeWebView: {} } }],
    ['WKWebView messageHandlers', { globals: { webkit: { messageHandlers: {} } } }],
    ['Electron runtime', { globals: { process: { versions: { electron: '32.0.0' } } } }],
    ['Tauri runtime', { globals: { __TAURI__: {} } }],
    ['offlineBuild dataset marker', { dataset: { offlineBuild: 'true' } }],
    ['dpadBuild dataset marker', { dataset: { dpadBuild: 'true' } }],
  ];
  for (const [label, opts] of blockedCases) {
    const res = runLoaderInEnv(opts);
    assert.equal(res.appended.length, 0, `Analytics loader MUST be blocked for ${label}`);
    assert.equal(res.win.va, undefined, `window.va MUST stay undefined for ${label}`);
  }

  // 3. Build regression test: dpad/offline ZIP strips loader and contains zero analytics scripts/references.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bizarro-analytics-zip-'));
  const tmpZip = path.join(tmpDir, 'dpad-check.zip');
  const tmpExtract = path.join(tmpDir, 'extracted');
  try {
    cp.execFileSync('python3', [path.join(ROOT, 'scripts', 'build-dpad.py'), tmpZip], { stdio: 'pipe' });
    cp.execFileSync('unzip', ['-q', tmpZip, '-d', tmpExtract]);

    const walk = (dir) => {
      const out = [];
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) out.push(...walk(full));
        else out.push(path.relative(tmpExtract, full).split(path.sep).join('/'));
      }
      return out;
    };
    const packagedFiles = walk(tmpExtract);
    assert.ok(!packagedFiles.includes('vercel-analytics.js'), 'dpad ZIP must NOT include vercel-analytics.js');
    assert.ok(!packagedFiles.some((f) => f.includes('_vercel/insights')), 'dpad ZIP must NOT include _vercel/insights files');

    for (const rel of ['index.html', 'support.html', 'privacy.html', 'terms.html']) {
      assert.ok(packagedFiles.includes(rel), `dpad ZIP missing expected HTML file ${rel}`);
    }
    for (const rel of packagedFiles) {
      if (rel.endsWith('.html') || rel.endsWith('.js')) {
        const content = fs.readFileSync(path.join(tmpExtract, rel), 'utf8').toLowerCase();
        assert.ok(!content.includes('vercel-analytics.js'), `Packaged ${rel} leaked vercel-analytics.js reference`);
        assert.ok(!content.includes('_vercel/insights'), `Packaged ${rel} leaked _vercel/insights reference`);
      }
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log(`PASS: Vercel Web Analytics runtime gate (${blockedCases.length} blocked + 3 allowed + idempotency), CSP/privacy checks, and tracking-free dpad ZIP stripping validated`);
}

async function runMoreGamesCrossPromoUnitTests() {
  const webDir = path.join(ROOT, 'web');
  const indexHtml = fs.readFileSync(path.join(webDir, 'index.html'), 'utf8');
  const sitemapXml = fs.readFileSync(path.join(webDir, 'sitemap.xml'), 'utf8');

  const expectedCrossPromoUrls = [
    'https://github.com/aryarashid/bizarro-melee/releases/latest',
    'https://www.rubixlabs.org/',
    'https://dpad.games/',
    'https://stellar-nexus-game.vercel.app/',
    'https://apps.apple.com/us/app/id6757282329?pt=127784283&ct=cross-bizarro&mt=8',
    'https://play.google.com/store/apps/details?id=com.aryarashid.stellarnexus&utm_source=cross_bizarro&utm_medium=web&utm_campaign=more_games',
    'https://rubix-labs-hq.github.io/rent-ruckus/',
    'https://apps.apple.com/us/app/id6838391936?pt=127784283&ct=cross-bizarro&mt=8',
    'https://play.google.com/store/apps/details?id=app.rentruckus.game&utm_source=cross_bizarro&utm_medium=web&utm_campaign=more_games',
    'https://aryarashid.github.io/perihelion-site/',
    'https://apps.apple.com/us/app/id6838392790?pt=127784283&ct=cross-bizarro&mt=8',
    'https://play.google.com/store/apps/details?id=games.perihelion.app&utm_source=cross_bizarro&utm_medium=web&utm_campaign=more_games',
    'https://stratus-game.vercel.app/',
    'https://apps.apple.com/us/app/id6840867894?pt=127784283&ct=cross-bizarro&mt=8',
    'https://play.google.com/store/apps/details?id=games.stratus.app&utm_source=cross_bizarro&utm_medium=web&utm_campaign=more_games',
    'https://all-clankers-must-die.vercel.app/',
  ];

  // Decode &amp; in HTML href attributes when checking exact target URLs.
  const hrefMatches = [...indexHtml.matchAll(/<a\b([^>]*)href="([^"]+)"([^>]*)>/gi)];
  const decodedHrefs = new Set(hrefMatches.map((m) => m[2].replaceAll('&amp;', '&')));
  for (const url of expectedCrossPromoUrls) {
    assert.ok(decodedHrefs.has(url), `web/index.html missing required cross-promo/CTA link: ${url}`);
  }
  for (const m of hrefMatches) {
    const attrs = `${m[1]} ${m[3]}`;
    if (/target="_blank"/i.test(attrs)) {
      assert.match(attrs, /rel="[^"]*\bnoopener\b[^"]*\bnoreferrer\b[^"]*"/i,
        `External link ${m[2]} with target="_blank" must set rel="noopener noreferrer"`);
    }
  }

  // Verify More Games heading, Release CTA copy, and guardrails (no forbidden links or em dashes in promo block).
  assert.ok(indexHtml.includes('More Games from Rubix Labs'), 'web/index.html missing "More Games from Rubix Labs" heading');
  assert.ok(indexHtml.includes('Download Latest Release'), 'web/index.html missing "Download Latest Release" CTA');
  const webOnlyBlock = indexHtml.match(/<!--\s*WEB-ONLY:START\s*-->([\s\S]*?)<!--\s*WEB-ONLY:END\s*-->/i);
  assert.ok(webOnlyBlock, 'web/index.html missing WEB-ONLY marker block around More Games section');
  assert.ok(!webOnlyBlock[1].includes('\u2014') && !/&mdash;/i.test(webOnlyBlock[1]),
    'More Games copy must not contain em dashes');
  assert.ok(!/github\.com\/[^"'\s]*all-clankers/i.test(indexHtml),
    'web/index.html must not link private All Clankers Must Die GitHub repo/releases');
  assert.ok(!/catalyst/i.test(webOnlyBlock[1]),
    'web/index.html must not link Catalyst CA');

  // Secondary HTML pages also make dpad.games clickable via data-web-only-link.
  for (const page of ['support.html', 'privacy.html', 'terms.html']) {
    const html = fs.readFileSync(path.join(webDir, page), 'utf8');
    assert.match(html, /<a\b[^>]*href="https:\/\/dpad\.games\/"[^>]*data-web-only-link[^>]*>dpad\.games<\/a>/i,
      `web/${page} must include clickable data-web-only-link for https://dpad.games/`);
  }

  // sitemap.xml lastmod updated for landing page.
  assert.match(
    sitemapXml,
    /<url>\s*<loc>https:\/\/bizarro-melee\.vercel\.app\/<\/loc>\s*<lastmod>2026-12-10<\/lastmod>\s*<\/url>/,
    'web/sitemap.xml must update landing page <lastmod> to 2026-12-10'
  );

  // Verify dpad ZIP build strips WEB-ONLY blocks and unwraps data-web-only-link anchors cleanly.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bizarro-more-games-zip-'));
  const tmpZip = path.join(tmpDir, 'bizarro-melee-dpad.zip');
  const tmpExtract = path.join(tmpDir, 'out');
  try {
    cp.execFileSync('python3', [path.join(ROOT, 'scripts', 'build-dpad.py'), tmpZip], { stdio: 'pipe' });
    fs.mkdirSync(tmpExtract, { recursive: true });
    cp.execFileSync('unzip', ['-q', tmpZip, '-d', tmpExtract]);
    const forbiddenTokens = [
      'web-only:start',
      'web-only:end',
      'data-web-only-link',
      'more-games',
      'cross-bizarro',
      'cross_bizarro',
      'releases/latest',
      'apps.apple.com',
      'play.google.com',
      'stellar-nexus-game.vercel.app',
      'rubix-labs-hq.github.io/rent-ruckus',
      'aryarashid.github.io/perihelion-site',
      'stratus-game.vercel.app',
      'all-clankers-must-die.vercel.app',
      'www.rubixlabs.org',
      'href="https://dpad.games',
    ];
    for (const rel of ['index.html', 'support.html', 'privacy.html', 'terms.html']) {
      const html = fs.readFileSync(path.join(tmpExtract, rel), 'utf8');
      const lower = html.toLowerCase();
      for (const tok of forbiddenTokens) {
        assert.ok(!lower.includes(tok), `dpad ZIP ${rel} leaked web-only token: ${tok}`);
      }
      assert.ok(html.includes('dpad.games'), `dpad ZIP ${rel} must retain plain dpad.games label text`);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log(`PASS: More Games cross-promo (${expectedCrossPromoUrls.length} URLs, UTM/Apple tokens, sitemap lastmod, and clean dpad ZIP stripping) validated`);
}

// Wave 6 unit tests: combat tech lockout, team/event explosive self-damage, and Training reset invariants.
async function runWave6UnitTests() {
  const { STATE, MODE, ITEM_FREQUENCY, MELEE } = await import('../web/js/constants.js');
  const { createMatch, stepMatch, resetTrainingMatch, spawnItemNow } = await import('../web/js/physics.js');
  const { createEmptyInput } = await import('../web/js/input.js');

  // 1. Ground shielding / L-canceling must NOT trigger techLock; double-tapping Shield in Tumble must NOT cancel an active techTimer.
  {
    const m = createMatch({
      mode: MODE.VS_STOCK, stageId: 'final-obligation', introFrames: 0, itemFrequency: ITEM_FREQUENCY.OFF,
      players: [{ port: 0, fighterId: 'faux' }, { port: 1, fighterId: 'garth' }],
    });
    const f = m.fighters[0];
    // Press Shield while grounded in IDLE
    const sh = createEmptyInput();
    sh.shield = sh.shieldPressed = true;
    stepMatch(m, [sh, createEmptyInput()]);
    assert.equal(f.techLock, 0, `Pressing Shield while grounded must not set techLock (got ${f.techLock})`);

    // Pressing Shield to L-cancel an airborne aerial (S.ATTACK) must also NOT set techLock
    f.grounded = false; f.onPlatformId = null; f.y = 80; f.vy = -4;
    f.state = STATE.ATTACK; f.moveKey = 'nair'; f.moveData = f.def.moves.nair; f.moveFrame = 4;
    stepMatch(m, [sh, createEmptyInput()]);
    assert.equal(f.techLock, 0, `Pressing Shield to L-cancel an aerial must not set techLock (got ${f.techLock})`);
    assert.ok(f.lCancelTimer > 0, 'L-cancel timer must still arm on airborne Shield press');

    // Now put fighter into airborne tumble falling onto deck 8 frames later and press Shield to tech
    f.grounded = false; f.onPlatformId = null; f.state = STATE.TUMBLE; f.stateFrame = 1;
    f.hitstun = 30; f.y = 40; f.vy = -8; f.kbVy = -2; f.kbVx = 0; f.techTimer = 0;
    let teched = false;
    for (let t = 0; t < 15; t++) {
      const inp = createEmptyInput();
      if (t === 0) inp.shield = inp.shieldPressed = true;
      stepMatch(m, [inp, createEmptyInput()]);
      if (m.events.some((e) => e.type === 'tech' && e.tech === 'TECH')) teched = true;
    }
    assert.ok(teched, 'Fighter must be able to tech after shielding on the ground <40 frames earlier');

    // Double-tapping Shield inside an already-open tech window must preserve techTimer (not wipe it to 0)
    const m2 = createMatch({
      mode: MODE.VS_STOCK, stageId: 'final-obligation', introFrames: 0, itemFrequency: ITEM_FREQUENCY.OFF,
      players: [{ port: 0, fighterId: 'faux' }, { port: 1, fighterId: 'garth' }],
    });
    const f2 = m2.fighters[0];
    f2.grounded = false; f2.onPlatformId = null; f2.state = STATE.TUMBLE; f2.stateFrame = 1;
    f2.hitstun = 40; f2.y = 95; f2.vy = -10; f2.kbVy = -2; f2.kbVx = 0; f2.techLock = 0; f2.techTimer = 0;
    let doubleTapTeched = false;
    for (let t = 0; t < 16; t++) {
      const inp = createEmptyInput();
      if (t === 0 || t === 3) inp.shield = inp.shieldPressed = true;
      stepMatch(m2, [inp, createEmptyInput()]);
      if (t === 3) assert.ok(f2.techTimer > 0, `Second Shield press during active tech window must not clear techTimer (got ${f2.techTimer})`);
      if (m2.events.some((e) => e.type === 'tech' && e.tech === 'TECH')) doubleTapTeched = true;
    }
    assert.ok(doubleTapTeched, 'Double-tapping Shield while tech window is open must still land TECH');

    // Anti-mash lockout still blocks a late Shield press after an early Tumble press expired
    const m3 = createMatch({
      mode: MODE.VS_STOCK, stageId: 'final-obligation', introFrames: 0, itemFrequency: ITEM_FREQUENCY.OFF,
      players: [{ port: 0, fighterId: 'faux' }, { port: 1, fighterId: 'garth' }],
    });
    const f3 = m3.fighters[0];
    f3.grounded = false; f3.onPlatformId = null; f3.state = STATE.TUMBLE; f3.stateFrame = 1;
    f3.hitstun = 60; f3.y = 400; f3.vy = -2; f3.kbVy = 0; f3.kbVx = 0;
    const p0 = createEmptyInput(); p0.shield = p0.shieldPressed = true;
    stepMatch(m3, [p0, createEmptyInput()]);
    assert.ok(f3.techLock > 0 && f3.techTimer > 0, 'Early Tumble Shield press opens tech window and starts lockout');
    for (let t = 0; t < MELEE.TECH_WINDOW + 2; t++) {
      f3.y = 400; f3.vy = 0; f3.state = STATE.TUMBLE; f3.hitstun = 40;
      stepMatch(m3, [createEmptyInput(), createEmptyInput()]);
    }
    assert.equal(f3.techTimer, 0, 'Early tech window should expire');
    assert.ok(f3.techLock > 0, 'Tech lockout should still be active after window expires');
    stepMatch(m3, [p0, createEmptyInput()]);
    assert.equal(f3.techTimer, 0, 'Shield press during active tech lockout must not open a new tech window');
  }

  // 2. Explosive items (Alarm-Omb) must still damage their own owner in Team Battle / Multi-Man / Events while protecting teammates.
  {
    const m = createMatch({
      mode: MODE.VS_STOCK, stageId: 'final-obligation', introFrames: 0, itemFrequency: ITEM_FREQUENCY.OFF,
      players: [
        { port: 0, fighterId: 'faux', team: 'red' },
        { port: 1, fighterId: 'garth', team: 'red' },
        { port: 2, fighterId: 'bario', team: 'blue' },
      ],
    });
    const [owner, mate, foe] = m.fighters;
    owner.x = 0; owner.y = 0; owner.grounded = true; owner.invulnFrames = 0;
    mate.x = 30; mate.y = 0; mate.grounded = true; mate.invulnFrames = 0;
    foe.x = -30; foe.y = 0; foe.grounded = true; foe.invulnFrames = 0;
    const bomb = spawnItemNow(m, 'alarm_omb', 0, 10);
    bomb.holderPort = owner.port;
    owner.heldItemId = bomb.id;
    bomb.state = 'held';
    bomb.fuse = 1;
    stepMatch(m, [createEmptyInput(), createEmptyInput(), createEmptyInput()]);
    assert.ok(owner.percent > 0, `Alarm-Omb explosion must damage its owner even when on a team (got ${owner.percent}%)`);
    assert.equal(mate.percent, 0, `Alarm-Omb explosion must NOT damage owner's teammate (got ${mate.percent}%)`);
    assert.ok(foe.percent > 0, `Alarm-Omb explosion must damage opponent (got ${foe.percent}%)`);
  }

  // 3. resetTrainingMatch must preserve Training mode, stage, fighters, CPU behavior & DI across partial, nullish, nested, and repeated resets.
  {
    const m = createMatch({
      mode: MODE.TRAINING, stageId: 'final-obligation', stocks: 99, timeSeconds: 0, itemFrequency: ITEM_FREQUENCY.OFF,
      trainingConfig: { cpuBehavior: 'stand', cpuDi: 'none' },
      players: [{ port: 0, fighterId: 'garth' }, { port: 1, fighterId: 'captain-pigeon', isCpu: true }],
    });
    // Update behavior/DI on a match originally constructed with nested trainingConfig, then reset twice
    m.trainingConfig.cpuBehavior = 'evade';
    m.trainingConfig.cpuDi = 'survival';
    m.timeScale = 0.5;
    m.status = 'paused';
    m._prePauseStatus = 'intro';
    resetTrainingMatch(m);
    assert.equal(m.mode, MODE.TRAINING, `resetTrainingMatch must stay in training mode, got ${m.mode}`);
    assert.equal(m.stage.id, 'final-obligation', `resetTrainingMatch must keep stage, got ${m.stage.id}`);
    assert.deepEqual(m.fighters.map((f) => f.fighterId), ['garth', 'captain-pigeon'], 'resetTrainingMatch must keep picked fighters');
    assert.equal(m.fighters[0].stocks, 99, 'resetTrainingMatch must keep 99 stocks');
    assert.equal(m.itemFrequency, ITEM_FREQUENCY.OFF, 'resetTrainingMatch must keep items off');
    assert.equal(m.trainingConfig.cpuBehavior, 'evade', 'resetTrainingMatch must preserve updated cpuBehavior over nested initial config');
    assert.equal(m.trainingConfig.cpuDi, 'survival', 'resetTrainingMatch must preserve updated cpuDi over nested initial config');
    assert.equal(m.timeScale, 0.5, 'resetTrainingMatch must preserve timeScale');
    assert.equal(m._prePauseStatus, 'playing', 'resetTrainingMatch while paused from intro must resume to playing, not intro');

    // Partial overwrite & nullish trainingConfig must also reset cleanly without throwing
    m.trainingConfig = { cpuBehavior: 'shield', cpuDi: 'combo' };
    resetTrainingMatch(m);
    assert.equal(m.mode, MODE.TRAINING, 'Repeated reset after partial trainingConfig must stay in training mode');
    assert.equal(m.trainingConfig.cpuBehavior, 'shield', 'Partial trainingConfig cpuBehavior preserved');
    assert.equal(m.trainingConfig.cpuDi, 'combo', 'Partial trainingConfig cpuDi preserved');

    m.trainingConfig = null;
    resetTrainingMatch(m);
    assert.equal(m.mode, MODE.TRAINING, 'Nullish trainingConfig reset must stay in training mode without throwing');
    assert.equal(m.stage.id, 'final-obligation', 'Nullish trainingConfig reset must keep current stage');
    assert.deepEqual(m.fighters.map((f) => f.fighterId), ['garth', 'captain-pigeon'], 'Nullish trainingConfig reset must keep current fighters');
  }

  console.log('PASS: Wave 6 unit tests (tech lockout isolation, team explosive self-damage, Training reset invariants)');
}

// Reliability wave 2: interrupted save reload flush, corrupted records/controller recovery,
// multi-tab localStorage freshness, and background tab audio suspension.
async function runReliabilityWave2UnitTests() {
  const { createDpadBridge } = await import('../web/js/dpad-sdk.js');
  const { InputManager } = await import('../web/js/input.js');
  const { SoundEngine } = await import('../web/js/audio.js');
  const hadWindow = 'window' in globalThis;
  const prevWindow = globalThis.window;
  const until = async (check, ms, label) => {
    const end = Date.now() + ms;
    while (!check()) {
      if (Date.now() > end) throw new Error(`${label} (timed out after ${ms}ms)`);
      await new Promise((r) => setTimeout(r, 5));
    }
  };
  const mkStorage = () => {
    const map = new Map();
    return {
      map,
      api: {
        getItem: (k) => (map.has(k) ? map.get(k) : null),
        setItem: (k, v) => { map.set(k, String(v)); },
        removeItem: (k) => { map.delete(k); },
      },
    };
  };
  const fast = { hostTimeoutMs: 60, saveIntervalMs: 5, saveRetryMs: 5 };
  try {
    // 1. Interrupted host save across reload: dirty local save must flush to host and clear dirty marker
    {
      const ls = mkStorage();
      ls.map.set('bizarro-melee:v1:save:records', JSON.stringify({ matchesWon: 6 }));
      ls.map.set('bizarro-melee:v1:dirty:save:records', '1');
      const stored = new Map();
      globalThis.window = {
        localStorage: ls.api,
        dpad: {
          version: 2,
          init: async () => ({ version: 2, player: { id: 'u-rel', name: 'P' } }),
          player: { get: async () => ({ id: 'u-rel', name: 'P' }) },
          requestStats: async () => true,
          saves: {
            load: async (slot) => stored.get(slot) ?? null,
            save: async (raw, slot) => { stored.set(slot, raw); return true; },
          },
        },
      };
      const bridge = createDpadBridge(fast);
      await bridge.init();
      const loaded = await bridge.loadSave('records');
      assert.deepEqual(loaded, { matchesWon: 6 }, 'Dirty local save must be returned on reload');
      await until(() => stored.has('records'), 500, 'Dirty local save from before reload must flush to host');
      assert.equal(ls.map.has('bizarro-melee:v1:dirty:save:records'), false, 'Dirty marker must clear once host accepts flushed save');
      // After dirty marker clears, newer host updates from another device are loaded cleanly.
      stored.set('records', JSON.stringify({ matchesWon: 9 }));
      assert.deepEqual(await bridge.loadSave('records'), { matchesWon: 9 }, 'Cleared dirty marker must allow future host loads');
    }

    // 2. Orphaned dirty flag with corrupted/array local payload must recover from host save
    {
      for (const badRaw of ['{bad json', '[]', 'null']) {
        const ls = mkStorage();
        ls.map.set('bizarro-melee:v1:save:settings', badRaw);
        ls.map.set('bizarro-melee:v1:dirty:save:settings', '1');
        globalThis.window = {
          localStorage: ls.api,
          dpad: {
            version: 2,
            init: async () => ({ version: 2, player: { id: 'u-rec', name: 'P' } }),
            player: { get: async () => ({ id: 'u-rec', name: 'P' }) },
            requestStats: async () => true,
            saves: {
              load: async (slot) => (slot === 'settings' ? JSON.stringify({ muted: true, sfx: 0.4 }) : null),
              save: async () => true,
            },
          },
        };
        const bridge = createDpadBridge(fast);
        await bridge.init();
        const recovered = await bridge.loadSave('settings');
        assert.deepEqual(recovered, { muted: true, sfx: 0.4 },
          `Orphaned dirty flag with corrupted local (${badRaw}) must recover from host`);
        assert.equal(ls.map.has('bizarro-melee:v1:dirty:save:settings'), false,
          `Orphaned dirty flag (${badRaw}) must be cleared`);
      }
    }

    // 3. Corrupted internal local records key (array, primitive subfields, bad types/negatives) must not break recordMatchResult or getLeaderboard
    {
      for (const corrupt of [
        '[]',
        '{"stats":"bad","boards":null,"achievements":123}',
        '{"stats":{"kos_scored":"12","homerun_best":"abc"},"boards":{"targets-time":-5,"multiman-kos":"bad"}}',
      ]) {
        const ls = mkStorage();
        ls.map.set('bizarro-melee:v1:records', corrupt);
        globalThis.window = { localStorage: ls.api };
        const bridge = createDpadBridge(fast);
        await bridge.recordMatchResult({
          won: true, kos: 3, wavedashes: 2, homerunFeet: 450, targetsTimeMs: 12500, multimanKos: 14,
        });
        const hr = await bridge.getLeaderboard('homerun-distance');
        const ko = await bridge.getLeaderboard('ko-total');
        const tg = await bridge.getLeaderboard('targets-time');
        const mm = await bridge.getLeaderboard('multiman-kos');
        assert.equal(hr[0]?.score, 450, `Corrupted records (${corrupt}) broke homerun leaderboard`);
        assert.equal(ko[0]?.score, 3, `Corrupted records (${corrupt}) broke ko-total leaderboard`);
        assert.equal(tg[0]?.score, 12500, `Corrupted records (${corrupt}) kept invalid targets-time (${tg[0]?.score})`);
        assert.equal(mm[0]?.score, 14, `Corrupted records (${corrupt}) broke multiman-kos leaderboard`);
        const persisted = JSON.parse(ls.map.get('bizarro-melee:v1:records'));
        assert.ok(persisted && typeof persisted === 'object' && !Array.isArray(persisted),
          `Persisted records must be a plain object after recovering from ${corrupt}`);
      }
    }

    // 4. Multi-tab localStorage freshness: writes from Tab A are visible to Tab B without reload
    {
      const ls = mkStorage();
      ls.map.set('bizarro-melee:v1:save:settings', JSON.stringify({ muted: false, sfx: 0.8 }));
      globalThis.window = { localStorage: ls.api };
      const tabA = createDpadBridge(fast);
      const tabB = createDpadBridge(fast);
      assert.deepEqual(await tabB.loadSave('settings'), { muted: false, sfx: 0.8 });
      await tabA.saveData({ muted: true, sfx: 0.3 }, 'settings');
      assert.deepEqual(await tabB.loadSave('settings'), { muted: true, sfx: 0.3 },
        'Tab B must observe Tab A localStorage writes instead of returning stale memory cache');
    }

    // 5. Corrupted empty-array controller binds must not unbind keyboard or override gamepad defaults
    {
      const im = new InputManager({ rootEl: null });
      im.setConfig({
        keyBinds: { attack: [], jump: [], special: ['KeyX'] },
        padBinds: { attack: [], shield: [] },
      });
      const cfg = im.getConfig();
      assert.ok(cfg.keyBinds.attack.length > 0, 'Empty keyBinds.attack array must not unbind keyboard attack');
      assert.ok(cfg.keyBinds.jump.length > 0, 'Empty keyBinds.jump array must not unbind keyboard jump');
      assert.deepEqual(cfg.keyBinds.special, ['KeyX'], 'Valid bindings in the same config must still apply');
      assert.equal(cfg.padBinds.attack, null, 'Empty padBinds.attack array must not override gamepad hardware layout');
      assert.equal(cfg.padBinds.shield, null, 'Empty padBinds.shield array must not override gamepad hardware layout');
    }

    // 6. SoundEngine background visibility suspends running AudioContext and resumes on return
    {
      const snd = new SoundEngine();
      let suspendCalls = 0;
      let resumeCalls = 0;
      snd.ctx = {
        state: 'running',
        currentTime: 1,
        suspend: async () => { suspendCalls++; snd.ctx.state = 'suspended'; },
        resume: async () => { resumeCalls++; snd.ctx.state = 'running'; },
      };
      snd.setBackgrounded(true);
      assert.equal(suspendCalls, 1, 'Hiding tab must suspend running AudioContext');
      assert.equal(snd.ctx.state, 'suspended');
      snd.setBackgrounded(false);
      assert.equal(resumeCalls, 1, 'Returning to tab must resume AudioContext suspended for background');
      assert.equal(snd.ctx.state, 'running');
      // If context was already suspended before hiding, returning must not auto-resume it.
      snd.ctx.state = 'suspended';
      snd.setBackgrounded(true);
      snd.setBackgrounded(false);
      assert.equal(resumeCalls, 1, 'Returning to tab must not auto-resume an AudioContext that was already suspended');
      // Quick tab switch while suspend() is still async/pending must still queue resume().
      snd.ctx.state = 'running';
      snd.ctx.suspend = async () => { suspendCalls++; }; // state not yet flipped synchronously
      snd.setBackgrounded(true);
      snd.setBackgrounded(false);
      assert.equal(resumeCalls, 2, 'Quick return while suspend() is pending must still call resume()');
    }

    // 7. Quota failure on saveData must not write a persistent dirty marker for stale localStorage data
    {
      const ls = mkStorage();
      ls.map.set('bizarro-melee:v1:save:records', JSON.stringify({ matchesWon: 5 }));
      const quotaApi = {
        getItem: (k) => ls.api.getItem(k),
        removeItem: (k) => ls.api.removeItem(k),
        setItem: (k, v) => {
          if (k.endsWith(':save:records')) throw new Error('QuotaExceededError');
          ls.api.setItem(k, v);
        },
      };
      globalThis.window = { localStorage: quotaApi };
      const bridge = createDpadBridge(fast);
      await bridge.saveData({ matchesWon: 8 }, 'records');
      assert.equal(ls.map.has('bizarro-melee:v1:dirty:save:records'), false,
        'Failed localStorage payload write must not write a persistent dirty marker for stale disk data');
      assert.deepEqual(await bridge.loadSave('records'), { matchesWon: 8 },
        'Current session still reads the newer in-memory snapshot after quota error');
    }

    // 8. Cross-tab dirty-save coordination (Codex PR #15 P2 regression):
    //    Tab A saves {matchesWon: 1}, Tab B loads while Tab A's save is in flight, then Tab A saves {matchesWon: 2}.
    //    Tab B must NOT race a competing stale cloud write that overwrites {matchesWon: 2} with {matchesWon: 1}.
    {
      const ls = mkStorage();
      const pendingWrites = [];
      const stored = new Map();
      const makeSdk = (tag) => ({
        version: 2,
        init: async () => ({ version: 2, player: { id: 'u-mt', name: 'P' } }),
        player: { get: async () => ({ id: 'u-mt', name: 'P' }) },
        requestStats: async () => true,
        saves: {
          load: async (slot) => stored.get(slot) ?? null,
          save: (raw, slot) => new Promise((resolve) => {
            pendingWrites.push({
              tag, slot, raw,
              finish: (ok = true) => { if (ok) stored.set(slot, raw); resolve(ok); },
            });
          }),
        },
      });
      const mtOpts = { hostTimeoutMs: 60, saveIntervalMs: 5, saveRetryMs: 5, dirtyLeaseMs: 80 };
      globalThis.window = { localStorage: ls.api, dpad: makeSdk('A') };
      const tabA = createDpadBridge(mtOpts);
      await tabA.init();
      globalThis.window = { localStorage: ls.api, dpad: makeSdk('B') };
      const tabB = createDpadBridge(mtOpts);
      await tabB.init();

      // Tab A saves {matchesWon: 1} -> enters in-flight cloud write
      await tabA.saveData({ matchesWon: 1 }, 'records');
      await until(() => pendingWrites.some((w) => w.tag === 'A'), 300, 'Tab A save #1 should start');

      // Tab B loads while Tab A is actively saving -> must read {matchesWon: 1} WITHOUT queuing a competing cloud write
      assert.deepEqual(await tabB.loadSave('records'), { matchesWon: 1 });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(pendingWrites.filter((w) => w.tag === 'B').length, 0,
        'Live Tab B must not start a competing cloud write while Tab A owns the dirty lease');

      // Tab A saves {matchesWon: 2}, write #1 finishes, then write #2 starts and finishes
      await tabA.saveData({ matchesWon: 2 }, 'records');
      pendingWrites.shift().finish(true);
      await until(() => pendingWrites.some((w) => w.tag === 'A' && JSON.parse(w.raw).matchesWon === 2), 300,
        'Tab A save #2 must start');
      while (pendingWrites.length) pendingWrites.shift().finish(true);
      await new Promise((r) => setTimeout(r, 30));

      assert.deepEqual(JSON.parse(stored.get('records')), { matchesWon: 2 },
        'Cloud must keep Tab A newer snapshot {matchesWon: 2}');
      assert.equal(ls.map.has('bizarro-melee:v1:dirty:save:records'), false,
        'Dirty marker must be cleared once Tab A newer snapshot lands');

      // Fresh reload loads {matchesWon: 2}
      globalThis.window = { localStorage: ls.api, dpad: makeSdk('C') };
      const tabC = createDpadBridge(mtOpts);
      await tabC.init();
      assert.deepEqual(await tabC.loadSave('records'), { matchesWon: 2 },
        'Reload after coordinated multi-tab save must load {matchesWon: 2}');

      // Also verify crashed-owner recovery: once an abandoned tab lease expires, another tab recovers and flushes it.
      const deadStored = new Map();
      const deadLs = mkStorage();
      deadLs.map.set('bizarro-melee:v1:save:records', JSON.stringify({ matchesWon: 11 }));
      deadLs.map.set('bizarro-melee:v1:dirty:save:records', JSON.stringify({
        owner: 'dead-tab', token: 'dead-tab:1', expiresAt: Date.now() + 40,
      }));
      globalThis.window = {
        localStorage: deadLs.api,
        dpad: {
          version: 2,
          init: async () => ({ version: 2, player: { id: 'u-dead', name: 'P' } }),
          player: { get: async () => ({ id: 'u-dead', name: 'P' }) },
          requestStats: async () => true,
          saves: {
            load: async (slot) => deadStored.get(slot) ?? null,
            save: async (raw, slot) => { deadStored.set(slot, raw); return true; },
          },
        },
      };
      const survivor = createDpadBridge(mtOpts);
      await survivor.init();
      assert.deepEqual(await survivor.loadSave('records'), { matchesWon: 11 });
      assert.equal(deadStored.has('records'), false, 'Must wait while foreign dirty lease is still active');
      await until(() => deadStored.has('records'), 500, 'Must recover and flush abandoned dirty save once lease expires');
      assert.deepEqual(JSON.parse(deadStored.get('records')), { matchesWon: 11 });
      assert.equal(deadLs.map.has('bizarro-melee:v1:dirty:save:records'), false);

      // And verify worst-case stale completion healing: if an older in-flight write lands after a newer tab synced,
      // the late writer detects the clobber and re-syncs the latest local snapshot back to the cloud.
      const healLs = mkStorage();
      const healStored = new Map();
      const healWrites = [];
      const healSdk = (tag) => ({
        version: 2,
        init: async () => ({ version: 2, player: { id: 'u-heal', name: 'P' } }),
        player: { get: async () => ({ id: 'u-heal', name: 'P' }) },
        requestStats: async () => true,
        saves: {
          load: async (slot) => healStored.get(slot) ?? null,
          save: (raw, slot) => new Promise((resolve) => {
            healWrites.push({
              tag, slot, raw,
              finish: (ok = true) => { if (ok) healStored.set(slot, raw); resolve(ok); },
            });
          }),
        },
      });
      healLs.map.set('bizarro-melee:v1:save:records', JSON.stringify({ matchesWon: 1 }));
      healLs.map.set('bizarro-melee:v1:dirty:save:records', JSON.stringify({
        owner: 'old', token: 'old:1', expiresAt: 0,
      }));
      globalThis.window = { localStorage: healLs.api, dpad: healSdk('slowB') };
      const slowB = createDpadBridge(mtOpts);
      await slowB.init();
      await slowB.loadSave('records');
      await until(() => healWrites.some((w) => w.tag === 'slowB'), 300, 'slowB recovery write should start');
      const slowWrite1 = healWrites.shift();

      // While slowB's write of 1 is in flight, fastA saves 2 and completes FIRST!
      globalThis.window = { localStorage: healLs.api, dpad: healSdk('fastA') };
      const fastA = createDpadBridge(mtOpts);
      await fastA.init();
      await fastA.saveData({ matchesWon: 2 }, 'records');
      await until(() => healWrites.some((w) => w.tag === 'fastA'), 300, 'fastA write of 2 should start');
      healWrites.shift().finish(true);
      await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual(JSON.parse(healStored.get('records')), { matchesWon: 2 });

      // Now slowB's older write of 1 completes late (clobbering cloud 2 -> 1); slowB must detect and heal cloud back to 2!
      slowWrite1.finish(true);
      await until(() => healWrites.some((w) => w.tag === 'slowB' && JSON.parse(w.raw).matchesWon === 2), 500,
        'Late completing stale write must detect clobber and re-sync newer local snapshot {matchesWon: 2}');
      healWrites.shift().finish(true);
      await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual(JSON.parse(healStored.get('records')), { matchesWon: 2 },
        'Cloud must be healed back to {matchesWon: 2} after out-of-order completion');
      assert.equal(healLs.map.has('bizarro-melee:v1:dirty:save:records'), false);
    }
  } finally {
    if (hadWindow) globalThis.window = prevWindow; else delete globalThis.window;
  }
  console.log('PASS: Reliability wave 2 unit tests (reload dirty-save flush, corrupted records/controller recovery, multi-tab sync, background audio)');
}

// A dpad saves.save that fails once (a network blip) must be retried. In a sandboxed iframe with no
// localStorage the host copy is the only one, so a dropped save means lost progress on the next visit.
async function runSaveRetryUnitTests() {
  const { createDpadBridge } = await import('../web/js/dpad-sdk.js');
  const hadWindow = 'window' in globalThis;
  const prevWindow = globalThis.window;
  const until = async (check, ms, label) => {
    const end = Date.now() + ms;
    while (!check()) {
      if (Date.now() > end) throw new Error(`${label} (timed out after ${ms}ms)`);
      await new Promise((r) => setTimeout(r, 5));
    }
  };
  const settle = (ms) => new Promise((r) => setTimeout(r, ms));
  const fast = { hostTimeoutMs: 60, saveIntervalMs: 5, saveRetryMs: 5 };
  const host = (save) => {
    const stored = new Map();
    const sdk = {
      version: 2,
      init: async () => ({ version: 2, player: { id: 'u', name: 'P' } }),
      player: { get: async () => ({ id: 'u', name: 'P' }) },
      requestStats: async () => true,
      saves: {
        load: async (slot) => stored.get(slot) ?? null,
        save: async (raw, slot) => {
          const ok = await save(slot);
          if (ok) stored.set(slot, raw);
          return ok;
        },
      },
    };
    return { sdk, stored };
  };
  try {
    // 1. No localStorage; the first host save fails, the next succeeds. Progress must reach the host
    //    and come back on a fresh visit.
    let calls = 0;
    const blip = host(async () => ++calls > 1);
    globalThis.window = { dpad: blip.sdk };
    let bridge = createDpadBridge(fast);
    await bridge.init();
    const receipt = await bridge.saveData({ matchesWon: 4 }, 'records');
    assert.deepEqual(receipt, { saved: true, durable: false }, 'The first receipt still reports the failed attempt');
    await until(() => blip.stored.has('records'), 1000, 'A failed host save must be retried until it lands');
    bridge = createDpadBridge(fast);
    await bridge.init();
    assert.deepEqual(await bridge.loadSave('records'), { matchesWon: 4 },
      'After a transient save failure, the next visit loads the saved progress');

    // 2. The host keeps failing: retries stop at a cap instead of hitting it forever.
    let failing = 0;
    const down = host(async () => { failing++; return false; });
    globalThis.window = { dpad: down.sdk };
    bridge = createDpadBridge(fast);
    await bridge.init();
    await bridge.saveData({ muted: true }, 'settings');
    await until(() => failing > 1, 1000, 'A failing host save must be retried at least once');
    await settle(400);
    const capped = failing;
    await settle(200);
    assert.equal(failing, capped, 'Retries against a host that keeps failing must stop');
    assert.ok(capped <= 5, `At most 5 attempts per snapshot (got ${capped})`);
    // A new snapshot starts a fresh set of attempts.
    await bridge.saveData({ muted: false }, 'settings');
    await until(() => failing > capped, 1000, 'A new snapshot is sent even after earlier retries gave up');

    // 3. One slot keeps failing; another slot must still land.
    const tries = { settings: 0, records: 0 };
    const mixed = host(async (slot) => { tries[slot]++; return slot !== 'settings'; });
    globalThis.window = { dpad: mixed.sdk };
    bridge = createDpadBridge(fast);
    await bridge.init();
    await bridge.saveData({ muted: true }, 'settings');
    await bridge.saveData({ matchesWon: 2 }, 'records');
    await until(() => mixed.stored.has('records'), 1000, 'A failing slot must not starve another slot');
    await until(() => tries.settings > 1, 1000, 'The failing slot is still retried');
    await settle(400);
  } finally {
    if (hadWindow) globalThis.window = prevWindow; else delete globalThis.window;
  }
  console.log('PASS: Failed dpad host saves retry with backoff, stop at a cap, and do not starve other slots');
}

// A dpad host call that never settles must not block boot (boot awaits init + 3 save loads before the frame loop).
// A boot load that times out has not seen the cloud copy. Saves made meanwhile stay local until the late
// copy is merged; they must never overwrite it from defaults or a stale local copy.
async function runLateCloudLoadUnitTests() {
  const { createDpadBridge } = await import('../web/js/dpad-sdk.js');
  const hadWindow = 'window' in globalThis;
  const prevWindow = globalThis.window;
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const makeHost = (cloud, loadMs, withStorage = true) => {
    const store = new Map();
    const sent = [];
    globalThis.window = {
      ...(withStorage ? { localStorage: {
        getItem: (k) => (store.has(k) ? store.get(k) : null),
        setItem: (k, v) => { store.set(k, String(v)); },
        removeItem: (k) => { store.delete(k); },
      } } : {}),
      dpad: {
        version: 2,
        init: async () => ({ version: 2, player: { id: 'u', name: 'P' } }),
        player: { get: async () => ({ id: 'u', name: 'P' }) },
        requestStats: async () => true,
        saves: {
          load: (slot) => new Promise((r) => setTimeout(() => r(cloud[slot] ?? null), loadMs)),
          save: async (data, slot) => { cloud[slot] = data; sent.push({ slot, data: JSON.parse(data) }); return true; },
        },
      },
    };
    return { store, sent };
  };
  const opts = { hostTimeoutMs: 30, saveIntervalMs: 0, saveRetryMs: 5 };
  try {
    for (const withStorage of [true, false]) {
      const cloud = { records: JSON.stringify({ wins: 250, events: ['a', 'b'] }) };
      const { sent } = makeHost(cloud, 90, withStorage);
      const bridge = createDpadBridge(opts);
      await bridge.init();
      let lateSeen = null;
      let mine = { wins: 0, events: [] };
      const loaded = await bridge.loadSave('records', {
        onLate: (late) => {
          lateSeen = late;
          mine = { wins: late.wins + mine.wins, events: [...new Set([...late.events, ...mine.events])] };
          bridge.saveData(mine, 'records');
        },
      });
      assert.equal(loaded, null, 'The timed-out load returns the empty local copy');
      mine = { wins: 1, events: [] };
      void bridge.saveData(mine, 'records');
      await wait(40);
      assert.equal(sent.length, 0, `storage=${withStorage}: a save from defaults must wait for the timed-out cloud load`);
      await wait(150);
      assert.deepEqual(lateSeen, { wins: 250, events: ['a', 'b'] }, 'onLate receives the late cloud copy');
      assert.deepEqual(JSON.parse(cloud.records), { wins: 251, events: ['a', 'b'] },
        `storage=${withStorage}: cloud progress was overwritten instead of merged`);
    }

    // A late copy with nothing to merge is mirrored locally and leaves the cloud untouched.
    {
      const cloud = { settings: JSON.stringify({ muted: true }) };
      const { store, sent } = makeHost(cloud, 60);
      const bridge = createDpadBridge(opts);
      await bridge.init();
      assert.equal(await bridge.loadSave('settings', { onLate: () => {} }), null);
      await wait(120);
      assert.equal(sent.length, 0, 'Nothing is written to the cloud when the player changed nothing');
      assert.equal(store.get('bizarro-melee:v1:save:settings'), JSON.stringify({ muted: true }), 'Late cloud copy is mirrored locally');
    }

    // No cloud save at all: the held local write goes out once the late load answers.
    {
      const cloud = {};
      const { sent } = makeHost(cloud, 60);
      const bridge = createDpadBridge(opts);
      await bridge.init();
      assert.equal(await bridge.loadSave('records'), null);
      void bridge.saveData({ wins: 1 }, 'records');
      await wait(20);
      assert.equal(sent.length, 0, 'Held until the late load answers');
      await wait(120);
      assert.deepEqual(sent.map((s) => s.data), [{ wins: 1 }], 'An empty cloud slot releases the held save');
    }

    // A held write that onLate does not keep is dropped; the cloud copy is adopted locally.
    {
      const cloud = { settings: JSON.stringify({ muted: false, sfx: 0.3 }) };
      const { store, sent } = makeHost(cloud, 60);
      const bridge = createDpadBridge(opts);
      await bridge.init();
      await bridge.loadSave('settings', { onLate: () => {} });
      void bridge.saveData({ muted: false, sfx: 0.8 }, 'settings');
      await wait(150);
      assert.equal(sent.length, 0, 'A defaults snapshot the merge did not keep never reaches the cloud');
      assert.equal(store.get('bizarro-melee:v1:save:settings'), cloud.settings, 'Local copy is the cloud copy');
      assert.equal(store.has('bizarro-melee:v1:dirty:save:settings'), false, 'No dirty marker is left to upload it later');
    }

    // Reload (or another tab) before the cloud answered: the unmerged local copy is merged, not uploaded.
    {
      const store = new Map();
      const localStorage = {
        getItem: (k) => (store.has(k) ? store.get(k) : null),
        setItem: (k, v) => { store.set(k, String(v)); },
        removeItem: (k) => { store.delete(k); },
      };
      const cloud = { records: JSON.stringify({ wins: 250 }) };
      const sent = [];
      const sdk = (load) => ({
        version: 2,
        init: async () => ({ version: 2, player: { id: 'u', name: 'P' } }),
        player: { get: async () => ({ id: 'u', name: 'P' }) },
        requestStats: async () => true,
        saves: { load, save: async (data, slot) => { cloud[slot] = data; sent.push(JSON.parse(data)); return true; } },
      });
      // Session 1: the host never answers; one win is saved locally.
      globalThis.window = { localStorage, dpad: sdk(() => new Promise(() => {})) };
      const first = createDpadBridge({ ...opts, dirtyLeaseMs: 20 });
      await first.init();
      assert.equal(await first.loadSave('records', { onLate: () => {} }), null);
      await first.saveData({ wins: 1 }, 'records');
      // Session 2 (a reload, or a second tab once the lease lapses): the host is healthy again.
      await wait(40);
      globalThis.window = { localStorage, dpad: sdk(async (slot) => cloud[slot] ?? null) };
      const second = createDpadBridge(opts);
      await second.init();
      let seenBase;
      const loaded = await second.loadSave('records', {
        onLate: (late, { base }) => {
          seenBase = base;
          second.saveData({ wins: Math.max(base?.wins ?? 0, late.wins) + (1 - (base?.wins ?? 0)) }, 'records');
        },
      });
      assert.deepEqual(loaded, { wins: 1 }, 'The reload shows the local copy while the cloud is read');
      await wait(80);
      assert.equal(seenBase, null, 'onLate gets the copy the unmerged snapshot was built on (none: a new device)');
      assert.ok(sent.every((d) => d.wins !== 1), `The unmerged snapshot was uploaded: ${JSON.stringify(sent)}`);
      assert.deepEqual(JSON.parse(cloud.records), { wins: 251 }, 'Cloud keeps its 250 wins plus the new one');
      assert.equal(store.has('bizarro-melee:v1:unmerged:save:records'), false, 'The unmerged marker is cleared after the merge');
    }

    // The first cloud read is lost but the host is healthy: the hold retries the read instead of waiting forever.
    {
      const cloud = { records: JSON.stringify({ wins: 250 }) };
      let calls = 0;
      const { sent } = makeHost(cloud, 0);
      globalThis.window.dpad.saves.load = (slot) => (++calls === 1 ? new Promise(() => {}) : Promise.resolve(cloud[slot]));
      const bridge = createDpadBridge(opts);
      await bridge.init();
      await bridge.loadSave('records', {
        onLate: (late) => { bridge.saveData({ wins: late.wins + 1 }, 'records'); },
      });
      void bridge.saveData({ wins: 1 }, 'records');
      await wait(150);
      assert.ok(calls >= 2, 'The cloud read is retried');
      assert.deepEqual(sent.map((s) => s.data), [{ wins: 251 }], 'The retried read releases the hold with merged progress');
    }

    // A retry that fails is not an empty slot: the hold stays and the next retry merges the cloud copy.
    {
      const cloud = { records: JSON.stringify({ wins: 250 }) };
      let calls = 0;
      const { store, sent } = makeHost(cloud, 0);
      globalThis.window.dpad.saves.load = (slot) => (++calls === 1 ? new Promise(() => {})
        : calls === 2 ? Promise.reject(new Error('temporary read failure')) : Promise.resolve(cloud[slot]));
      const bridge = createDpadBridge(opts);
      await bridge.init();
      await bridge.loadSave('records', {
        onLate: (late) => { bridge.saveData({ wins: late.wins + 1 }, 'records'); },
      });
      void bridge.saveData({ wins: 1 }, 'records');
      await wait(200);
      assert.ok(calls >= 3, 'The read is retried after a failed retry');
      assert.ok(sent.every((s) => s.data.wins !== 1), `A failed read released the unmerged save: ${JSON.stringify(sent)}`);
      assert.deepEqual(JSON.parse(cloud.records), { wins: 251 }, 'Cloud keeps its 250 wins plus the new one');
      assert.equal(store.has('bizarro-melee:v1:unmerged:save:records'), false, 'The unmerged marker is cleared after the merge');
    }

    // A host that rejects every read (some may reject a slot that was never saved) releases the hold once retries run out.
    {
      let calls = 0;
      const { sent } = makeHost({}, 0);
      globalThis.window.dpad.saves.load = () => { calls++; return Promise.reject(new Error('no such slot')); };
      const bridge = createDpadBridge({ ...opts, hostTimeoutMs: 5 });
      await bridge.init();
      // The first read hangs past the timeout so the slot is held; later reads all reject.
      globalThis.window.dpad.saves.load = () => (++calls === 1 ? new Promise(() => {}) : Promise.reject(new Error('no such slot')));
      await bridge.loadSave('records', { onLate: () => {} });
      void bridge.saveData({ wins: 1 }, 'records');
      await wait(250);
      assert.deepEqual(sent.map((s) => s.data), [{ wins: 1 }], 'After the last retry fails, the held save goes out as for an empty slot');
    }
  } finally {
    if (hadWindow) globalThis.window = prevWindow; else delete globalThis.window;
  }
  console.log('PASS: Saves made before a timed-out cloud load answers are held and merged, never overwrite cloud progress');
}

// A Star KO delays the final-stock loss for its animation. A fighter KO'd that way must never be the winner.
async function runStarKoEndUnitTests() {
  const { createMatch, stepMatch } = await import('../web/js/physics.js');
  const { STATE } = await import('../web/js/constants.js');
  const setup = (players) => createMatch({
    mode: 'vs-stock', stageId: 'final-obligation', stocks: 1, timeSeconds: 0, itemFrequency: 'off', introFrames: 0, players,
  });
  const launch = (m, f, where) => Object.assign(f, {
    grounded: false, onPlatformId: null, state: STATE.AIRBORNE, x: 0, vx: 0, vy: 0, kbVx: 0, kbVy: 0,
    y: where === 'top' ? m.stage.blastzones.top + 5 : m.stage.blastzones.bottom - 5,
  });
  const ffa = () => setup([0, 1, 2].map((port) => ({ port, fighterId: 'bario' })));

  // Same frame, every port order: the result must not depend on who took the top blastzone.
  for (const topPort of [0, 1, 2]) {
    const m = ffa();
    for (const f of m.fighters) launch(m, f, f.port === topPort ? 'top' : 'bottom');
    stepMatch(m);
    assert.equal(m.status, 'playing', `topPort=${topPort}: a fighter mid Star KO won the match (winner ${m.winnerPort})`);
    assert.equal(m.suddenDeath, true, `topPort=${topPort}: a three-way same-frame KO goes to Sudden Death`);
    assert.deepEqual(m.fighters.map((f) => f.stocks), [1, 1, 1], `topPort=${topPort}: all three tied fighters are in Sudden Death`);
  }

  // Staggered: P1 is Star KO'd first, then the other two fall on later frames inside the 54-frame window.
  {
    const m = ffa();
    launch(m, m.fighters[0], 'top');
    stepMatch(m);
    assert.ok(m.fighters[0].starKoTimer > 0, 'P1 is in a Star KO');
    for (let i = 0; i < 5; i++) stepMatch(m);
    launch(m, m.fighters[2], 'bottom');
    stepMatch(m);
    assert.equal(m.status, 'playing', 'Two fighters still in after P3 falls');
    for (let i = 0; i < 5; i++) stepMatch(m);
    launch(m, m.fighters[1], 'bottom');
    stepMatch(m);
    assert.notEqual(m.winnerPort, 0, 'P1 was Star KO\'d first and must not win when the others fall during its animation');
    assert.equal(m.suddenDeath, true, 'The Star KO\'d fighter and the last faller are settled together, as in a same-frame KO');
    assert.equal(m.fighters[2].state, STATE.DEAD, 'P3, out before them, is not in Sudden Death');
    for (let i = 0; i < 200; i++) stepMatch(m);
    assert.ok(m.fighters.every((f) => !(f.starKoTimer > 0)), 'No Star KO timer is left frozen');
  }

  // A pending Star KO with stocks left still wins once everyone else is out.
  {
    const m = setup([0, 1, 2].map((port) => ({ port, fighterId: 'bario' })));
    m.fighters[0].stocks = 2;
    launch(m, m.fighters[0], 'top');
    stepMatch(m);
    launch(m, m.fighters[1], 'bottom');
    launch(m, m.fighters[2], 'bottom');
    stepMatch(m);
    assert.equal(m.status, 'ended');
    assert.equal(m.winnerPort, 0, 'A fighter with a stock left after its Star KO wins');
    assert.equal(m.suddenDeath, false);
  }

  // Teams: a final-stock Star KO with a teammate still standing gives that team the win.
  {
    const m = setup([0, 1, 2, 3].map((port) => ({ port, fighterId: 'bario', team: port % 2 ? 'blue' : 'red' })));
    launch(m, m.fighters[0], 'top');
    stepMatch(m);
    assert.ok(m.fighters[0].starKoTimer > 0, 'Red P1 is in a Star KO');
    launch(m, m.fighters[1], 'bottom');
    launch(m, m.fighters[3], 'bottom');
    stepMatch(m);
    assert.equal(m.status, 'ended');
    assert.equal(m.winningTeam, 'red', 'Red P3 is still standing, so red wins');
  }

  // VS Time always respawns: two Star KOs on the same frame both play out in full.
  {
    const m = createMatch({
      mode: 'vs-time', stageId: 'final-obligation', stocks: 1, timeSeconds: 120, itemFrequency: 'off', introFrames: 0,
      players: [0, 1].map((port) => ({ port, fighterId: 'bario' })),
    });
    for (const f of m.fighters) launch(m, f, 'top');
    stepMatch(m);
    assert.ok(m.fighters.every((f) => f.starKoTimer > 50), 'VS Time Star KOs are not cut short');
    assert.equal(m.status, 'playing');
  }
  console.log('PASS: A final-stock Star KO cannot win; same-frame KOs resolve the same in every port order');
}

async function runHostStallUnitTests() {
  const { createDpadBridge } = await import('../web/js/dpad-sdk.js');
  const hadWindow = 'window' in globalThis;
  const prevWindow = globalThis.window;
  const store = new Map();
  const localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
    removeItem: (k) => { store.delete(k); },
  };
  const never = () => new Promise(() => {});
  const within = (promise, ms, label) => Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} still pending after ${ms}ms (host stall blocks boot)`)), ms)),
  ]);
  const TIMEOUT = 60;
  try {
    // 1. sdk.init never settles: init() must still resolve, and the late init must fill in the player.
    let finishInit;
    globalThis.window = { localStorage, dpad: {
      version: 2,
      init: () => new Promise((r) => { finishInit = r; }),
      player: { get: async () => ({ id: 'u1', name: 'Late Host' }) },
      requestStats: async () => true,
      // The first load hangs too, so only the late init (not a load response) can clear the stall.
      saves: { load: (() => { let n = 0; return () => (n++ === 0 ? never() : Promise.resolve({ matchesWon: 7 })); })(), save: async () => true },
    } };
    let bridge = createDpadBridge({ hostTimeoutMs: TIMEOUT });
    const initRes = await within(bridge.init(), 1000, 'init() with hung sdk.init');
    assert.equal(initRes.player, null, 'Timed-out init has no player yet');
    const t1 = Date.now();
    assert.equal(await within(bridge.loadSave('records'), 1000, 'loadSave after init stall'), null,
      'While the host is stalled, loadSave returns the (empty) local copy');
    assert.ok(Date.now() - t1 < TIMEOUT, 'A stalled init must not add a second full timeout to each save load');
    finishInit({ version: 2, player: { id: 'u1', name: 'Late Host' } });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(bridge.getPlayer()?.name, 'Late Host', 'Real init keeps running after the boot wait times out');
    assert.deepEqual(await within(bridge.loadSave('records'), 1000, 'loadSave after late init'), { matchesWon: 7 },
      'Once the late init lands, loads read the host again');

    // 2. saves.load never settles: loadSave falls back to local, the next loads skip the wait, a late response clears the stall.
    store.clear();
    store.set('bizarro-melee:v1:save:records', JSON.stringify({ matchesWon: 3 }));
    let loadCalls = 0;
    let releaseLoad = () => {};
    globalThis.window = { localStorage, dpad: {
      version: 2,
      init: async () => ({ version: 2, player: { id: 'u2', name: 'P' } }),
      player: { get: async () => ({ id: 'u2', name: 'P' }) },
      requestStats: async () => true,
      saves: {
        load: (slot) => {
          loadCalls++;
          if (loadCalls === 1) return new Promise((r) => { releaseLoad = r; });
          if (loadCalls === 2) return never();
          return Promise.resolve(slot === 'records' ? { matchesWon: 9 } : null);
        },
        save: async () => true,
      },
    } };
    bridge = createDpadBridge({ hostTimeoutMs: TIMEOUT });
    await within(bridge.init(), 1000, 'init()');
    assert.deepEqual(await within(bridge.loadSave('records'), 1000, 'loadSave with hung saves.load'), { matchesWon: 3 },
      'Hung saves.load must fall back to the local copy');
    const t0 = Date.now();
    assert.equal(await within(bridge.loadSave('settings'), 1000, 'second loadSave while host stalled'), null);
    assert.ok(Date.now() - t0 < TIMEOUT, 'Once the host stalls, later boot loads must not each wait out another timeout');
    releaseLoad({ matchesWon: 3 });
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(await within(bridge.loadSave('records'), 1000, 'loadSave after host recovered'), { matchesWon: 9 },
      'A late host response clears the stall so later loads read the host again');
  } finally {
    if (hadWindow) globalThis.window = prevWindow; else delete globalThis.window;
  }
  console.log('PASS: Hung dpad host init/saves.load cannot block boot (shared timeout budget, local fallback, late recovery)');
}

// Rebinding on the Controller screen: one key or button belongs to one action.
async function runRebindUnitTests() {
  const { InputManager, defaultConfig } = await import('../web/js/input.js');
  const owners = (binds, code) => Object.entries(binds).filter(([, codes]) => (codes || []).includes(code)).map(([a]) => a);
  const press = (im, code) => {
    im.keys.clear(); im.taps.clear();
    im.keys.add(code); im.taps.add(code);
    const f = im.poll(1, false, [0])[0];
    im.keys.clear(); im.taps.clear();
    return f;
  };

  // Keyboard: J moves from Attack to Jump; Attack keeps Z; pressing J only jumps.
  const im = new InputManager({ rootEl: null });
  let cfg = im.rebindKey('jump', 'KeyJ');
  assert.deepEqual(cfg.keyBinds.jump, ['KeyJ']);
  assert.deepEqual(owners(cfg.keyBinds, 'KeyJ'), ['jump']);
  assert.deepEqual(cfg.keyBinds.attack, ['KeyZ']);
  let f = press(im, 'KeyJ');
  assert.equal(f.jump, true);
  assert.equal(f.attack, false, 'J must not also attack after it was rebound to Jump');
  assert.equal(press(im, 'KeyZ').attack, true, 'Attack still works on Z');

  // A lone key that gets taken swaps to the rebound action's old key.
  cfg = im.rebindKey('attack', 'KeyO');
  assert.deepEqual(cfg.keyBinds.shortHop, ['KeyZ']);
  assert.deepEqual(owners(cfg.keyBinds, 'KeyO'), ['attack']);

  // With no old key free, the action falls back to one of its own free defaults, never to empty.
  const imB = new InputManager({ rootEl: null });
  imB.setConfig({ keyBinds: { attack: ['KeyQ'], taunt: ['KeyQ'] } }); // an old save that already shares a key
  cfg = imB.rebindKey('attack', 'KeyQ');
  assert.deepEqual(cfg.keyBinds.attack, ['KeyQ']);
  assert.deepEqual(cfg.keyBinds.taunt, ['KeyT'], 'Taunt falls back to its default T');
  for (const [action, codes] of Object.entries(cfg.keyBinds)) assert.ok(codes.length > 0, `${action} must not be left unbound`);
  // Nothing free at all (Grab's old key is Q itself, Taunt's defaults are T, taken by Jump, and Q):
  // keep the shared key rather than unbind the action.
  const imC = new InputManager({ rootEl: null });
  imC.setConfig({ keyBinds: { taunt: ['KeyQ'], grab: ['KeyQ'], jump: ['KeyT'] } });
  cfg = imC.rebindKey('grab', 'KeyQ');
  assert.deepEqual(cfg.keyBinds.grab, ['KeyQ']);
  assert.deepEqual(cfg.keyBinds.taunt, ['KeyQ'], 'With no free key, Taunt keeps Q instead of being unbound');

  // A swap never hands out a movement key. Jump's old keys start with W, which is Up.
  const imW = new InputManager({ rootEl: null });
  cfg = imW.rebindKey('jump', 'KeyO');
  assert.deepEqual(cfg.keyBinds.shortHop, ['Space'], 'Short Hop must swap to Space, not W');
  imW.rebindKey('attack', 'KeyJ');
  cfg = imW.rebindKey('jump', 'KeyJ');
  assert.ok(!cfg.keyBinds.attack.includes('KeyW'), `Attack must not get W: ${cfg.keyBinds.attack}`);
  f = press(imW, 'KeyW');
  assert.equal(f.attack, false, 'Pressing Up (W) must not attack');
  assert.equal(Boolean(f.shortHopPressed), false, 'Pressing Up (W) must not short hop');
  assert.equal(f.moveY, 1);
  // W left on Jump is not a usable Jump key, so Jump still gets a real key.
  const imT = new InputManager({ rootEl: null });
  imT.setConfig({ tapJump: false });
  imT.rebindKey('attack', 'Space');
  cfg = imT.rebindKey('special', 'KeyI');
  assert.ok(cfg.keyBinds.jump.some((c) => !['KeyW', 'ArrowUp'].includes(c)), `Jump must keep a usable key: ${cfg.keyBinds.jump}`);
  const usable = cfg.keyBinds.jump.find((c) => c !== 'KeyW');
  assert.equal(press(imT, usable).jump, true, 'Jump still works from the keyboard with tap-jump off');
  // Invalid input is ignored.
  const before = JSON.stringify(im.getConfig());
  im.rebindKey('nope', 'KeyP');
  im.rebindKey('attack', '');
  assert.equal(JSON.stringify(im.getConfig()), before);
  // A saved, fixed config reloads unchanged.
  const reloaded = new InputManager({ rootEl: null });
  reloaded.setConfig(JSON.parse(JSON.stringify(im.getConfig())));
  assert.deepEqual(reloaded.getConfig().keyBinds, im.getConfig().keyBinds);
  assert.deepEqual(defaultConfig().keyBinds.attack, ['KeyJ', 'KeyZ'], 'Defaults are not mutated by rebinding');

  // Gamepad (standard layout: A=0 attack, B=1 special, X/Y=2/3 jump, Start=9 pause).
  const origNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  try {
    let pressed = [];
    const pad = () => [{
      index: 0, connected: true, mapping: 'standard',
      id: 'Xbox Wireless Controller (STANDARD GAMEPAD Vendor: 045e Product: 0b13)',
      axes: [0, 0, 0, 0],
      buttons: Array.from({ length: 17 }, (_, i) => ({ pressed: pressed.includes(i), value: pressed.includes(i) ? 1 : 0 })),
    }];
    Object.defineProperty(globalThis, 'navigator', { value: { getGamepads: pad }, configurable: true });
    const pim = new InputManager({ rootEl: null });
    const padPress = (btn) => { pressed = [btn]; const r = pim.poll(1, false, [0])[0]; pressed = []; pim.poll(1, false, [0]); return r; };
    pim.poll(1, false, [0]);
    cfg = pim.rebindPadButton('attack', 1);
    assert.deepEqual(cfg.padBinds.attack, [1]);
    assert.deepEqual(cfg.padBinds.special, [0], 'Special lost B, so it swaps to A');
    assert.equal(cfg.padBinds.jump, null, 'Untouched actions keep following the hardware layout');
    assert.equal(cfg.padBinds.pause, null, 'Pause is never changed by a rebind');
    f = padPress(1);
    assert.equal(f.attack, true);
    assert.equal(f.special, false, 'B must not also fire Special after it was rebound to Attack');
    assert.equal(padPress(0).special, true);
    cfg = pim.rebindPadButton('grab', 3);
    assert.deepEqual(cfg.padBinds.jump, [2], 'Jump keeps X once Y moves to Grab');
    f = padPress(3);
    assert.equal(f.grab, true);
    assert.equal(f.jump, false);
    cfg = pim.rebindPadButton('attack', 9);
    assert.equal(cfg.padBinds.pause, null, 'Binding Start to Attack leaves pause alone');
    // Z-jump: the last Grab button (RB = 5) jumps. Rebinding RB must not quietly move jump to LB.
    const zim = new InputManager({ rootEl: null });
    zim.setConfig({ zJump: true });
    zim.poll(1, false, [0]);
    cfg = zim.rebindPadButton('attack', 5);
    assert.equal(cfg.padBinds.grab, null, 'With Z-jump on, Grab keeps its Z button');
    pressed = [4];
    f = zim.poll(1, false, [0])[0];
    pressed = [];
    assert.equal(f.jump, false, 'LB must not start jumping after a rebind with Z-jump on');
    assert.equal(f.grab, true);
    const prevCfg = JSON.stringify(pim.getConfig());
    pim.rebindPadButton('pause', 0);
    pim.rebindPadButton('attack', -1);
    assert.equal(JSON.stringify(pim.getConfig()), prevCfg, 'Invalid pad rebinds are ignored');
  } finally {
    if (origNav) Object.defineProperty(globalThis, 'navigator', origNav);
    else delete globalThis.navigator;
  }
  console.log('PASS: Rebinding a key or pad button removes it from other actions, swaps lone bindings and never unbinds an action');
}

async function runKeyboardCueUnitTests() {
  const { buildKeyboardCue, formatKeyCode, KeyboardCueTracker, KB_CUE_MIN_PLAYING_FRAMES, KB_CUE_MAX_PLAYING_FRAMES } =
    await import('../web/js/kb-cue.js');
  const { defaultConfig, InputManager } = await import('../web/js/input.js');
  const defs = defaultConfig();

  // Key formatting
  assert.equal(formatKeyCode('KeyZ'), 'Z');
  assert.equal(formatKeyCode('Digit1'), '1');
  assert.equal(formatKeyCode('ShiftLeft'), 'Shift');
  assert.equal(formatKeyCode('Space'), 'Space');
  assert.equal(formatKeyCode('Numpad3'), 'Num 3');
  assert.equal(formatKeyCode('Semicolon'), ';');

  // Default bindings, tapJump on
  const def = buildKeyboardCue(defs, defs);
  assert.equal(def.custom, false);
  assert.equal(def.text, 'KEYS  Move WASD / Arrows · Jump W / Space · Attack J · Special K · Shield L · Pause Esc');

  // Default bindings, tapJump off: W no longer jumps, so only the dedicated key is shown
  const noTap = buildKeyboardCue({ ...defs, tapJump: false }, defs);
  assert.equal(noTap.custom, false);
  assert.equal(noTap.text, 'KEYS  Move WASD / Arrows · Jump Space · Attack J · Special K · Shield L · Pause Esc');

  // Remapped bindings flow through the real InputManager.setConfig validation path
  const im = new InputManager({ rootEl: null });
  im.setConfig({ keyBinds: { attack: ['KeyZ'], special: ['KeyX'], jump: ['KeyC'], shield: ['ShiftLeft'] } });
  const remap = buildKeyboardCue(im.getConfig(), defs);
  assert.equal(remap.custom, true);
  assert.equal(remap.text, 'CUSTOM KEYS  Move WASD / Arrows · Jump W / C · Attack Z · Special X · Shield Shift · Pause Esc');
  im.setConfig({ tapJump: false });
  assert.equal(buildKeyboardCue(im.getConfig(), defs).items.find((i) => i.action === 'jump').keys.join(' / '), 'C');
  // Jump bound only to W with tapJump off has no working key: never claim W jumps
  im.setConfig({ keyBinds: { jump: ['KeyW'] } });
  assert.deepEqual(buildKeyboardCue(im.getConfig(), defs).items.find((i) => i.action === 'jump').keys, ['Unbound']);
  // A non-core remap (taunt) keeps the default label
  assert.equal(buildKeyboardCue({ ...defs, keyBinds: { ...defs.keyBinds, taunt: ['KeyY'] } }, defs).custom, false);

  // Tracker: shows in intro, dwell freezes while paused, dismiss after 2s floor once moved + acted
  const mk = () => ({ status: 'intro' });
  const kb = (match, extra = {}) => ({ match, screen: 'match', inputMode: 'keyboard', touchUi: false, ...extra });
  let t = new KeyboardCueTracker();
  let m = mk();
  assert.equal(t.update(kb(m)), false, 'Unarmed tracker never shows');
  assert.equal(t.arm(m), true);
  assert.equal(t.update(kb(m, { advance: true })), true, 'Visible during intro');
  m.status = 'playing';
  for (let i = 0; i < 50; i++) t.update(kb(m, { advance: true }));
  m.status = 'paused';
  for (let i = 0; i < 500; i++) assert.equal(t.update({ ...kb(m), screen: 'pause', advance: false }), false, 'Hidden while paused');
  assert.equal(t.playingFrames, 50, 'Dwell timer frozen while paused');
  m.status = 'playing';
  assert.equal(t.update(kb(m)), true, 'Reappears on resume');
  t.update(kb(m, { advance: true, p1Input: { moveX: 1 } }));
  t.update(kb(m, { advance: true, p1Input: { attackPressed: true } }));
  assert.equal(t.visible, true, 'Holds through the 2s floor even after move + action');
  let n = t.playingFrames;
  while (t.update(kb(m, { advance: true }))) n++;
  assert.equal(t.playingFrames, KB_CUE_MIN_PLAYING_FRAMES, 'Dismissed at the 2s floor after move + action');
  // Once per session
  const m2 = mk();
  assert.equal(t.arm(m2), false, 'Second Quick Fight in the session does not re-arm');
  assert.equal(t.update(kb(m2, { advance: true })), false);

  // Idle player: max dwell
  t = new KeyboardCueTracker();
  m = mk(); t.arm(m); m.status = 'playing';
  let frames = 0;
  while (t.update(kb(m, { advance: true }))) frames++;
  assert.equal(t.playingFrames, KB_CUE_MAX_PLAYING_FRAMES, 'Idle cue dismisses after 6s of play');

  // Touch UI and gamepad suppress without consuming the session slot or the dwell timer
  for (const bad of [{ touchUi: true }, { inputMode: 'touch' }, { inputMode: 'gamepad' }]) {
    t = new KeyboardCueTracker(); m = mk(); t.arm(m); m.status = 'playing';
    for (let i = 0; i < 30; i++) assert.equal(t.update(kb(m, { ...bad, advance: true })), false, `Suppressed for ${JSON.stringify(bad)}`);
    assert.equal(t.shownThisSession, false, 'Suppressed cue does not consume the session slot');
    assert.equal(t.playingFrames, 0, 'Dwell does not run while suppressed');
    // A physical key on a touch laptop (or a keyboard after a pad) then shows it
    assert.equal(t.update(kb(m)), true, 'Shows once the player switches to the keyboard');
    // ...and switching away after it was seen ends it for the match
    assert.equal(t.update(kb(m, bad)), false);
    assert.equal(t.update(kb(m)), false, 'Stays dismissed after switching back');
  }
  // Mid-cue hot-plug
  t = new KeyboardCueTracker(); m = mk(); t.arm(m);
  assert.equal(t.update(kb(m)), true);
  assert.equal(t.update(kb(m, { inputMode: 'gamepad' })), false, 'Gamepad hot-plug hides the cue');
  assert.equal(t.done, true, 'Hot-plug ends the cue for the match');
  // Leaving the match or a different match dismisses
  t = new KeyboardCueTracker(); m = mk(); t.arm(m);
  assert.equal(t.update(kb(mk())), false, 'A match that was not armed never shows');
  t = new KeyboardCueTracker(); m = mk(); t.arm(m);
  t.update({ ...kb(m), screen: 'results' });
  assert.equal(t.update(kb(m)), false, 'Leaving the match dismisses');
  console.log('PASS: Keyboard cue formatting, defaults, remaps, tapJump, dwell/pause, touch & gamepad suppression');
}

// Headless Chromium proof for the first Quick Fight keyboard controls cue.
async function runKeyboardCueBrowserChecks(openFrame) {
  const seedController = (cfg) => ({
    fn: (c) => { try { localStorage.setItem('bizarro-melee:v1:save:controller', c); } catch {} },
    arg: JSON.stringify(cfg),
  });
  const cueState = (frame) => frame.evaluate(() => {
    const el = document.getElementById('hud-kb-cue');
    const cs = getComputedStyle(el);
    return {
      hidden: el.hidden,
      text: [...el.children].map((c) => c.textContent.trim()).join(' '),
      custom: el.dataset.custom,
      pointerEvents: cs.pointerEvents,
      focusInside: el.contains(document.activeElement),
      focusables: el.querySelectorAll('button, a, input, select, [tabindex]').length,
      touch: document.body.dataset.touch,
      screen: window.__BIZARRO_MELEE__.getState().screen,
      status: window.__BIZARRO_MELEE__.getMatch()?.status || '',
      tracker: window.__BIZARRO_MELEE__.getKeyboardCue(),
    };
  });
  const clickQuickFight = (frame) => frame.locator('#btn-quick-fight').click();
  const waitStatus = (frame, s) => frame.waitForFunction((st) => window.__BIZARRO_MELEE__.getMatch()?.status === st, s, { timeout: 8000 });
  const cueOverlaps = (frame) => frame.evaluate(() => {
    const r = document.getElementById('hud-kb-cue').getBoundingClientRect();
    const hit = [];
    for (const sel of ['.hud-top', '#hud-fighters', '#hud-banner', '#hud-vs-splash', '#hud-tech-feed']) {
      const el = document.querySelector(sel);
      if (!el || el.hidden) continue;
      const o = el.getBoundingClientRect();
      if (o.width && o.height && r.left < o.right && r.right > o.left && r.top < o.bottom && r.bottom > o.top) hit.push(sel);
    }
    return { hit, h: Math.round(r.height), w: Math.round(r.width), vw: innerWidth };
  });
  const DEFAULT_TEXT = 'KEYS Move WASD / Arrows Jump W / Space Attack J Special K Shield L Pause Esc';

  // 1. Clean desktop guest: visible in intro, no focus/pointer capture, no overlap, keys reach the fighter,
  //    dwell frozen while paused, dismissed after move + action, once per session.
  {
    const s = await openFrame();
    await clickQuickFight(s.frame);
    let st = await cueState(s.frame);
    assert.equal(st.status, 'intro', 'Quick Fight should start in intro');
    assert.equal(st.hidden, false, 'Cue must show during VS/READY/GO intro');
    assert.equal(st.text, DEFAULT_TEXT);
    assert.equal(st.custom, '0');
    assert.equal(st.pointerEvents, 'none');
    assert.equal(st.focusInside, false);
    assert.equal(st.focusables, 0);
    const overlaps = await cueOverlaps(s.frame);
    assert.deepEqual(overlaps.hit, [], `Cue overlaps HUD: ${overlaps.hit.join(', ')}`);
    assert.ok(overlaps.h <= 40 && overlaps.w <= overlaps.vw, `Cue must stay a single compact row (${overlaps.w}x${overlaps.h})`);
    await s.page.screenshot({ path: path.join(OUT_DIR, '15-kb-cue-intro.png') });

    await waitStatus(s.frame, 'playing');
    // Pause freezes the dwell timer and hides the cue
    await s.page.keyboard.press('Escape');
    await s.page.waitForTimeout(150);
    const paused1 = await cueState(s.frame);
    assert.equal(paused1.screen, 'pause');
    assert.equal(paused1.hidden, true, 'Cue hidden while paused');
    await s.page.waitForTimeout(700);
    const paused2 = await cueState(s.frame);
    assert.equal(paused2.tracker.playingFrames, paused1.tracker.playingFrames, 'Dwell timer frozen while paused');
    await s.frame.locator('#btn-pause-resume').click();
    await s.page.waitForTimeout(100);
    assert.equal((await cueState(s.frame)).hidden, false, 'Cue returns on resume');

    // Keys still reach the game (cue swallows nothing)
    const x0 = await s.frame.evaluate(() => window.__BIZARRO_MELEE__.getMatch().fighters[0].x);
    await s.page.keyboard.down('KeyD');
    await s.page.waitForTimeout(350);
    await s.page.keyboard.up('KeyD');
    await s.page.keyboard.press('KeyJ');
    const x1 = await s.frame.evaluate(() => window.__BIZARRO_MELEE__.getMatch().fighters[0].x);
    assert.ok(x1 > x0 + 5, `P1 must move right with D while the cue is up (${x0} -> ${x1})`);
    await s.frame.waitForFunction(() => window.__BIZARRO_MELEE__.getKeyboardCue().done, null, { timeout: 8000 });
    st = await cueState(s.frame);
    assert.equal(st.hidden, true, 'Cue dismissed after move + action');
    assert.ok(st.tracker.playingFrames >= 120 && st.tracker.playingFrames < 360,
      `Dismiss should land between the 2s floor and 6s cap (${st.tracker.playingFrames})`);

    // Second Quick Fight in the same session: no cue
    await s.frame.evaluate(() => window.__BIZARRO_MELEE__.openScreen('title'));
    await clickQuickFight(s.frame);
    await s.page.waitForTimeout(150);
    assert.equal((await cueState(s.frame)).hidden, true, 'Cue must not reappear on a second Quick Fight');
    await s.ctx.close();
    console.log('PASS: Keyboard cue (defaults) shows in intro, no focus/pointer capture, no HUD overlap, pause-frozen, dismissed, once per session');
  }

  // 2. Stored remap, tapJump off, and denied storage
  {
    const s = await openFrame({ __initScript: seedController({ keyBinds: { attack: ['KeyZ'], special: ['KeyX'], jump: ['KeyC'], shield: ['ShiftLeft'] } }) });
    await clickQuickFight(s.frame);
    const st = await cueState(s.frame);
    assert.equal(st.hidden, false);
    assert.equal(st.custom, '1');
    assert.equal(st.text, 'CUSTOM KEYS Move WASD / Arrows Jump W / C Attack Z Special X Shield Shift Pause Esc');
    const cOver = await cueOverlaps(s.frame);
    assert.deepEqual(cOver.hit, [], `Custom cue overlaps HUD: ${cOver.hit.join(', ')}`);
    assert.ok(cOver.h <= 40, `Custom cue must stay one row at 1280x720 (${cOver.h}px)`);
    await s.page.screenshot({ path: path.join(OUT_DIR, '16-kb-cue-custom.png') });
    await s.ctx.close();

    const t = await openFrame({ __initScript: seedController({ tapJump: false }) });
    await clickQuickFight(t.frame);
    const tst = await cueState(t.frame);
    assert.equal(tst.hidden, false);
    assert.equal(tst.text, 'KEYS Move WASD / Arrows Jump Space Attack J Special K Shield L Pause Esc');
    await t.ctx.close();

    const d = await openFrame({ viewport: { width: 1440, height: 900 } }, true);
    await clickQuickFight(d.frame);
    const dst = await cueState(d.frame);
    assert.equal(dst.hidden, false);
    assert.equal(dst.text, DEFAULT_TEXT);
    const dOver = await cueOverlaps(d.frame);
    assert.deepEqual(dOver.hit, [], `Cue overlaps HUD at 1440x900: ${dOver.hit.join(', ')}`);
    assert.ok(dOver.h <= 40, `Cue must stay one row at 1440x900 (${dOver.h}px)`);
    await d.ctx.close();
    console.log('PASS: Keyboard cue reflects stored remaps (CUSTOM KEYS), tapJump off, and denied-storage defaults at 1440x900');
  }

  // 3. Touch-capable phone: cue never shows; hybrid laptop: a touch hides it immediately
  {
    const m = await openFrame({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    await m.frame.locator('#btn-quick-fight').tap();
    let sawCue = false;
    for (let i = 0; i < 20; i++) {
      const st = await cueState(m.frame);
      assert.equal(st.touch, '1', 'Touch controls should be up');
      if (!st.hidden) sawCue = true;
      await m.page.waitForTimeout(100);
    }
    assert.equal(sawCue, false, 'Cue must stay hidden on touch through intro and play');
    await m.ctx.close();

    // Touch laptop: mouse-click Quick Fight with no key pressed yet -> touch UI, no cue;
    // the first physical key hides touch controls and brings the cue up.
    const h = await openFrame({ hasTouch: true });
    await clickQuickFight(h.frame);
    let hst = await cueState(h.frame);
    assert.equal(hst.touch, '1', 'Touch laptop starts with touch controls');
    assert.equal(hst.hidden, true, 'No cue over touch controls');
    await h.page.keyboard.press('ShiftLeft');
    await h.page.waitForTimeout(80);
    hst = await cueState(h.frame);
    assert.equal(hst.touch, '0', 'Physical key hides touch controls');
    assert.equal(hst.hidden, false, 'Physical key on a hybrid device shows the cue');
    await h.page.touchscreen.tap(640, 360);
    await h.page.waitForTimeout(50);
    hst = await cueState(h.frame);
    assert.equal(hst.touch, '1');
    assert.equal(hst.hidden, true, 'Touch on a hybrid device hides the cue');
    await h.ctx.close();
    console.log('PASS: Keyboard cue suppressed on touch and hidden by a hybrid touch');
  }

  // 4. Gamepad: connected before launch keeps it hidden; mid-cue hot-plug hides it without phantom edges
  {
    const installPad = () => {
      const pad = {
        index: 0, connected: true, mapping: 'standard', timestamp: 1,
        id: 'Xbox Wireless Controller (STANDARD GAMEPAD Vendor: 045e Product: 0b13)',
        axes: [0, 0, 0, 0],
        buttons: Array.from({ length: 17 }, () => ({ pressed: false, value: 0 })),
      };
      Object.defineProperty(navigator, 'getGamepads', { value: () => [pad, null, null, null], configurable: true });
      const ev = new Event('gamepadconnected');
      Object.defineProperty(ev, 'gamepad', { value: pad });
      window.dispatchEvent(ev);
    };
    const g = await openFrame();
    await g.frame.evaluate(installPad);
    await clickQuickFight(g.frame);
    for (let i = 0; i < 10; i++) {
      assert.equal((await cueState(g.frame)).hidden, true, 'Cue hidden with a gamepad connected');
      await g.page.waitForTimeout(100);
    }
    assert.equal(await g.frame.evaluate(() => document.getElementById('pad-hint-bar')?.hidden ?? true), true, 'Pad hint bar hidden in match');
    await g.ctx.close();

    const hp = await openFrame();
    await clickQuickFight(hp.frame);
    assert.equal((await cueState(hp.frame)).hidden, false);
    const plugFrame = await hp.frame.evaluate(() => window.__BIZARRO_MELEE__.getMatch().frame);
    await hp.frame.evaluate(installPad);
    await hp.frame.waitForFunction(() => document.getElementById('hud-kb-cue').hidden, null, { timeout: 5000 }).catch(() => {});
    const hiddenFrame = await hp.frame.evaluate(() => window.__BIZARRO_MELEE__.getMatch().frame);
    // One rAF can run several fixed-step catch-up ticks right after launch; the unit test pins the same-tick hide.
    assert.ok(hiddenFrame - plugFrame <= 10, `Cue must hide on the first render after hot-plug (${plugFrame} -> ${hiddenFrame})`);
    await hp.page.waitForTimeout(200);
    const after = await cueState(hp.frame);
    assert.equal(after.hidden, true, `Gamepad hot-plug hides the cue (${JSON.stringify(after)})`);
    assert.equal(after.focusInside, false);
    assert.equal(after.screen, 'match', 'Hot-plug must not pause the match');
    assert.notEqual(after.status, 'paused');
    await hp.ctx.close();
    console.log('PASS: Keyboard cue suppressed with a gamepad and hidden on mid-cue hot-plug (no pause edge)');
  }

  // 5. Narrow desktop / embedded iframe viewports: one row, no clipping or overflow, no HUD overlap,
  //    still inert (pointer-events none, aria-hidden, no focusables). A very long remap may wrap,
  //    but must stay inside the viewport without splitting an item or touching the HUD.
  {
    const cueLayout = (frame) => frame.evaluate(() => {
      const el = document.getElementById('hud-kb-cue');
      const r = el.getBoundingClientRect();
      return {
        left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top), bottom: Math.round(r.bottom),
        w: Math.round(r.width), h: Math.round(r.height), vw: innerWidth, vh: innerHeight,
        overflowX: el.scrollWidth - el.clientWidth,
        overflowY: el.scrollHeight - el.clientHeight,
        splitItems: [...el.children].filter((c) => c.getClientRects().length !== 1).map((c) => c.textContent.trim()),
        ariaHidden: el.getAttribute('aria-hidden'),
      };
    });
    const REMAP = { keyBinds: { attack: ['KeyZ'], special: ['KeyX'], jump: ['KeyC'], shield: ['ShiftLeft'] } };
    const LONG_REMAP = { keyBinds: { attack: ['NumpadEnter'], special: ['Backspace'], jump: ['ControlRight'], shield: ['ShiftRight'] } };
    const configs = [
      { name: 'default', cfg: null, text: DEFAULT_TEXT, oneRow: true },
      { name: 'custom', cfg: REMAP, text: 'CUSTOM KEYS Move WASD / Arrows Jump W / C Attack Z Special X Shield Shift Pause Esc', oneRow: true },
      { name: 'tapJump-off', cfg: { tapJump: false }, text: 'KEYS Move WASD / Arrows Jump Space Attack J Special K Shield L Pause Esc', oneRow: true },
      { name: 'long-remap', cfg: LONG_REMAP, text: 'CUSTOM KEYS Move WASD / Arrows Jump W / R-Ctrl Attack Num Enter Special Backspace Shield R-Shift Pause Esc', oneRow: false },
    ];
    const evidence = [];
    for (const [vw, vh] of [[768, 520], [960, 540]]) {
      for (const c of configs) {
        if (!c.oneRow && vw !== 768) continue;
        const s = await openFrame({ viewport: { width: vw, height: vh }, ...(c.cfg ? { __initScript: seedController(c.cfg) } : {}) });
        await clickQuickFight(s.frame);
        const tag = `${vw}x${vh} ${c.name}`;
        const st = await cueState(s.frame);
        assert.equal(st.status, 'intro', `${tag}: Quick Fight should start in intro`);
        assert.equal(st.hidden, false, `${tag}: cue must show`);
        assert.equal(st.text, c.text, `${tag}: cue text`);
        assert.equal(st.pointerEvents, 'none', `${tag}: cue must not capture pointer`);
        assert.equal(st.focusInside, false, `${tag}: cue must not hold focus`);
        assert.equal(st.focusables, 0, `${tag}: cue must have no focusables`);
        const lay = await cueLayout(s.frame);
        assert.equal(lay.ariaHidden, 'true', `${tag}: cue must stay aria-hidden`);
        assert.ok(lay.left >= 0 && lay.right <= lay.vw && lay.top >= 0 && lay.bottom <= lay.vh,
          `${tag}: cue clipped by viewport (${JSON.stringify(lay)})`);
        assert.ok(lay.overflowX <= 0 && lay.overflowY <= 0, `${tag}: cue content overflows its box (${JSON.stringify(lay)})`);
        assert.deepEqual(lay.splitItems, [], `${tag}: cue items must never break mid-item`);
        if (c.oneRow) assert.ok(lay.h <= 40, `${tag}: cue must stay one row (${lay.w}x${lay.h})`);
        else assert.ok(lay.h <= 64, `${tag}: long remap may wrap to at most two rows (${lay.w}x${lay.h})`);
        const ov = await cueOverlaps(s.frame);
        assert.deepEqual(ov.hit, [], `${tag}: cue overlaps HUD: ${ov.hit.join(', ')}`);
        evidence.push(`${tag} ${lay.w}x${lay.h}`);
        await s.page.screenshot({ path: path.join(OUT_DIR, `17-kb-cue-${vw}x${vh}-${c.name}.png`) });
        await s.ctx.close();
      }
    }
    console.log(`PASS: Keyboard cue fits narrow viewports without clipping or HUD overlap (${evidence.join('; ')})`);
  }
}

// Controller screen rebinds and the tech-feed toggle, driven through the real UI in the sandboxed iframe.
async function runControllerScreenBrowserChecks(openFrame, gameUrl) {
  const CTRL_KEY = 'bizarro-melee:v1:save:controller';
  const SETTINGS_KEY = 'bizarro-melee:v1:save:settings';
  // Run both checks before failing so one red run reports each regression.
  const failures = [];
  const check = async (fn) => { try { await fn(); } catch (err) { failures.push(err); console.log(`FAIL: ${err.message}`); } };

  // 1. Rebinding a key must take it off every other action. Before the fix, binding Jump to J left
  //    J on Attack too, so one press of J jumped and attacked.
  await check(async () => {
    const s = await openFrame();
    await s.frame.locator('#btn-controller-open').click();
    const row = (label) => s.frame.locator('#ctrl-rebind-list button', { hasText: label });
    // Rows read "<key> / B<pad button>"; compare the keyboard key only.
    const rowKey = async (label) => (await row(label).locator('kbd').textContent()).split(' / ')[0].trim();
    const saved = async () => JSON.parse(await s.frame.evaluate((k) => localStorage.getItem(k), CTRL_KEY) || 'null');
    const owners = (binds, code) => Object.entries(binds).filter(([, codes]) => (codes || []).includes(code)).map(([a]) => a);

    await row('Jump (X/Y)').click();
    await s.page.keyboard.press('j');
    let cfg = await saved();
    assert.ok(cfg, 'Rebinding a key must save the controller config');
    assert.deepEqual(cfg.keyBinds.jump, ['KeyJ']);
    assert.deepEqual(owners(cfg.keyBinds, 'KeyJ'), ['jump'],
      `J is still bound to more than one action after rebinding Jump to J: ${owners(cfg.keyBinds, 'KeyJ').join(', ')}`);
    assert.deepEqual(cfg.keyBinds.attack, ['KeyZ'], 'Attack keeps its other default key (Z) once J moves to Jump');
    assert.equal(await rowKey('Attack (A)'), 'Z', 'The Attack row must stop showing J');

    // An action whose only key is taken swaps to the rebound action's old key instead of keeping a duplicate.
    await row('Attack (A)').click();
    await s.page.keyboard.press('o');
    cfg = await saved();
    assert.deepEqual(cfg.keyBinds.attack, ['KeyO']);
    assert.deepEqual(owners(cfg.keyBinds, 'KeyO'), ['attack'], 'O must belong only to Attack');
    assert.deepEqual(cfg.keyBinds.shortHop, ['KeyZ'], 'Short Hop lost its only key, so it takes Attack\'s old key');
    assert.equal(await rowKey('Short Hop'), 'Z');

    // The fixed bindings survive a reload.
    await s.page.reload();
    await s.page.waitForTimeout(600);
    s.frame = s.page.frames().find((f) => f.url().startsWith(gameUrl));
    await s.frame.waitForFunction(() => Boolean(window.__BIZARRO_MELEE__), { timeout: 10000 });
    await s.frame.locator('#btn-controller-open').click();
    assert.equal(await rowKey('Jump (X/Y)'), 'J');
    assert.equal(await rowKey('Attack (A)'), 'O');
    assert.equal(await rowKey('Short Hop'), 'Z');
    await s.ctx.close();
    console.log('PASS: Rebinding a key on the Controller screen removes it from every other action (and swaps a lone key)');
  });

  // 1b. Same for a gamepad button: binding B to Attack must take it off Special (B's default action).
  await check(async () => {
    const s = await openFrame();
    await s.frame.evaluate(() => {
      window.__mockPad = { pressed: [] };
      const mk = () => ({
        index: 0, connected: true, mapping: 'standard', timestamp: performance.now(), axes: [0, 0, 0, 0],
        id: 'Xbox Wireless Controller (STANDARD GAMEPAD Vendor: 045e Product: 0b13)',
        buttons: Array.from({ length: 17 }, (_, i) => ({ pressed: window.__mockPad.pressed.includes(i), value: window.__mockPad.pressed.includes(i) ? 1 : 0 })),
      });
      Object.defineProperty(navigator, 'getGamepads', { value: () => [mk(), null, null, null], configurable: true });
    });
    await s.frame.locator('#btn-controller-open').click();
    await s.frame.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    const row = (label) => s.frame.locator('#ctrl-rebind-list button', { hasText: label });
    await row('Attack (A)').click();
    await s.frame.evaluate(() => { window.__mockPad.pressed = [1]; });
    await s.frame.waitForFunction((k) => {
      try { return Array.isArray(JSON.parse(localStorage.getItem(k) || 'null')?.padBinds?.attack); } catch { return false; }
    }, CTRL_KEY, { timeout: 3000 }).catch(() => {});
    await s.frame.evaluate(() => { window.__mockPad.pressed = []; });
    await s.frame.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    const cfg = JSON.parse(await s.frame.evaluate((k) => localStorage.getItem(k), CTRL_KEY) || 'null');
    assert.deepEqual(cfg?.padBinds?.attack, [1], 'Pressing B while Attack is listening binds B to Attack');
    assert.deepEqual(cfg.padBinds.special, [0], 'B is still bound to Special after rebinding it to Attack (Special should swap to A)');
    assert.equal(cfg.padBinds.jump, null, 'Untouched pad actions keep following the controller layout');
    assert.equal((await row('Special (B)').locator('kbd').textContent()).trim(), 'K / B0');
    await s.ctx.close();
    console.log('PASS: Rebinding a gamepad button on the Controller screen removes it from the other action');
  });

  // 2. Turning off the tech & combo feed must survive a reload. Before the fix it was never saved.
  await check(async () => {
    const s = await openFrame();
    await s.frame.locator('#btn-controller-open').click();
    const box = () => s.frame.locator('#inp-tech-feed');
    assert.equal(await box().isChecked(), true, 'Tech feed starts on');
    await box().click();
    assert.equal(await box().isChecked(), false);
    const savedSettings = JSON.parse(await s.frame.evaluate((k) => localStorage.getItem(k), SETTINGS_KEY) || 'null');
    assert.equal(savedSettings?.techFeed, false, 'Turning the tech feed off must save it');
    await s.page.reload();
    await s.page.waitForTimeout(600);
    s.frame = s.page.frames().find((f) => f.url().startsWith(gameUrl));
    await s.frame.waitForFunction(() => Boolean(window.__BIZARRO_MELEE__), { timeout: 10000 });
    await s.frame.locator('#btn-controller-open').click();
    // The checkbox is redrawn from the live in-game setting each time this screen opens.
    assert.equal(await box().isChecked(), false, 'Tech feed turned itself back on after a reload');
    await s.ctx.close();
    console.log('PASS: Tech & combo feed setting is saved and restored on reload');
  });
  if (failures.length) throw failures[0];
}

// Reliability wave 5: the results screen ignores mashed buttons for a moment, and a setting changed
// while dpad is still loading saves does not overwrite the rest of the saved settings and controls.
async function runWave5BrowserChecks(openFrame) {
  const SETTINGS_KEY = 'bizarro-melee:v1:save:settings';
  const CTRL_KEY = 'bizarro-melee:v1:save:controller';
  const failures = [];
  const check = async (fn) => { try { await fn(); } catch (err) { failures.push(err); console.log(`FAIL: ${err.message}`); } };
  const installPad = (frame) => frame.evaluate(() => {
    window.__mockPad = { pressed: [] };
    const mk = () => ({
      index: 0, connected: true, mapping: 'standard', timestamp: performance.now(), axes: [0, 0, 0, 0],
      id: 'Xbox Wireless Controller (STANDARD GAMEPAD Vendor: 045e Product: 0b13)',
      buttons: Array.from({ length: 17 }, (_, i) => ({ pressed: window.__mockPad.pressed.includes(i), value: window.__mockPad.pressed.includes(i) ? 1 : 0 })),
    });
    Object.defineProperty(navigator, 'getGamepads', { value: () => [mk(), null, null, null], configurable: true });
  });
  // Ends the live match the way physics does (GAME! banner, then Results after endTimer frames).
  const endMatch = (frame) => frame.evaluate(() => {
    const m = window.__BIZARRO_MELEE__.getMatch();
    m.status = 'ended';
    m.winnerPort = 0;
    m.endTimer = 20;
    window.__endedMatch = m;
  });
  const resultsState = (frame) => frame.evaluate(() => ({
    screen: window.__BIZARRO_MELEE__.getState().screen,
    sameMatch: window.__BIZARRO_MELEE__.getMatch() === window.__endedMatch,
  }));

  // 1. Mashing through the GAME! banner must land on Results and stay there. Before the fix the first
  //    fresh press on Results acted at once: pad A or keyboard Space (P1 jump) started a rematch and
  //    pad B quit to the title, so the player never saw who won.
  await check(async () => {
    for (const how of ['pad A', 'pad B', 'Space']) {
      const s = await openFrame();
      if (how.startsWith('pad')) await installPad(s.frame);
      await s.frame.evaluate(() => window.__BIZARRO_MELEE__.startQuickMatch());
      await s.page.waitForTimeout(300);
      await endMatch(s.frame);
      // Mash (about 8 presses a second) until Results opens, and on until the lock has under 0.3s left.
      for (let i = 0; i < 30; i++) {
        const st = await s.frame.evaluate(() => window.__BIZARRO_MELEE__.getState());
        const lockLeft = st.resultsLockMs ?? Infinity; // a build without the lock reports nothing: keep mashing
        if (st.screen === 'results' ? lockLeft <= 300 : st.screen !== 'match') break;
        if (how === 'Space') {
          await s.page.keyboard.press('Space');
          await s.page.waitForTimeout(120);
        } else {
          await s.frame.evaluate((b) => { window.__mockPad.pressed = [b]; }, how === 'pad A' ? 0 : 1);
          await s.page.waitForTimeout(60);
          await s.frame.evaluate(() => { window.__mockPad.pressed = []; });
          await s.page.waitForTimeout(60);
        }
      }
      const st = await resultsState(s.frame);
      assert.deepEqual(st, { screen: 'results', sameMatch: true },
        `Mashing ${how} through the GAME! banner skipped the Results screen (now on "${st.screen}", same match: ${st.sameMatch})`);
      // Once the one-second lock is over, the same input works again.
      await s.frame.waitForFunction(() => window.__BIZARRO_MELEE__.getState().resultsLockMs === 0, null, { timeout: 5000 });
      if (how === 'Space') {
        await s.page.keyboard.press('Space');
      } else {
        await s.frame.evaluate((b) => { window.__mockPad.pressed = [b]; }, how === 'pad A' ? 0 : 1);
        await s.frame.waitForFunction(() => window.__BIZARRO_MELEE__.getState().screen !== 'results', null, { timeout: 2000 }).catch(() => {});
        await s.frame.evaluate(() => { window.__mockPad.pressed = []; });
      }
      await s.page.waitForTimeout(200);
      const after = await resultsState(s.frame);
      const want = how === 'pad B' ? 'title' : 'match';
      assert.equal(after.screen, want, `${how} on Results after the lock should go to ${want}, got ${after.screen}`);
      if (want === 'match') assert.equal(after.sameMatch, false, `${how} after the lock should start a rematch`);
      await s.ctx.close();
    }
    console.log('PASS: Mashing pad A / pad B / Space through GAME! stays on Results; the same input works after the lock');
  });

  // 1b. On a phone the touch buttons hide when the match ends, so a mashing finger taps Results itself.
  //     A tap during the lock is ignored and works after it. A mouse click works at once.
  await check(async () => {
    const t = await openFrame({ hasTouch: true, isMobile: true, viewport: { width: 844, height: 390 } });
    const ib = await t.page.locator('iframe').boundingBox();
    await t.frame.evaluate(() => window.__BIZARRO_MELEE__.startQuickMatch());
    await t.page.waitForTimeout(300);
    await endMatch(t.frame);
    const btn = await t.frame.waitForFunction(() => {
      if (window.__BIZARRO_MELEE__.getState().screen !== 'results') return null;
      const el = document.getElementById('btn-results-rematch');
      if (!el) return null;
      let r = el.getBoundingClientRect();
      if (r.width <= 0) return null;
      if (r.top < 0 || r.bottom > window.innerHeight) {
        el.scrollIntoView({ block: 'center' });
        r = el.getBoundingClientRect();
      }
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }, null, { timeout: 5000, polling: 'raf' }).then((h) => h.jsonValue());
    await t.page.touchscreen.tap(ib.x + btn.x, ib.y + btn.y);
    await t.page.waitForTimeout(100);
    assert.deepEqual(await resultsState(t.frame), { screen: 'results', sameMatch: true }, 'A tap on Rematch the moment Results opens must be ignored');
    await t.frame.waitForFunction(() => window.__BIZARRO_MELEE__.getState().resultsLockMs === 0, null, { timeout: 5000 });
    await t.frame.locator('#btn-results-rematch').tap();
    await t.page.waitForTimeout(200);
    assert.equal((await resultsState(t.frame)).screen, 'match', 'A tap on Rematch after the lock must start the rematch');
    await t.ctx.close();

    const m = await openFrame();
    const mib = await m.page.locator('iframe').boundingBox();
    await m.frame.evaluate(() => window.__BIZARRO_MELEE__.startQuickMatch());
    await m.page.waitForTimeout(300);
    await endMatch(m.frame);
    const mbtn = await m.frame.waitForFunction(() => {
      const st = window.__BIZARRO_MELEE__.getState();
      if (st.screen !== 'results') return null;
      const r = document.getElementById('btn-results-title')?.getBoundingClientRect();
      return r && r.width > 0 ? { x: r.left + r.width / 2, y: r.top + r.height / 2, lockMs: st.resultsLockMs } : null;
    }, null, { timeout: 5000, polling: 'raf' }).then((h) => h.jsonValue());
    assert.ok(mbtn.lockMs > 0, 'Results lock should be active');
    await m.page.mouse.click(mib.x + mbtn.x, mib.y + mbtn.y);
    await m.page.waitForTimeout(100);
    assert.equal((await resultsState(m.frame)).screen, 'title', 'A mouse click on Results works during the lock');
    await m.ctx.close();
    console.log('PASS: Touch taps on Results wait for the lock; mouse clicks work at once');
  });

  // 2. A setting changed while dpad is still loading saves must not wipe the rest. Before the fix the
  //    change saved a full snapshot of the defaults, and that snapshot then won over the saved
  //    copy, so saved volume, screen shake, flash and key bindings were all reset.
  await check(async () => {
    const stub = {
      fn: () => {
        let release;
        const gate = new Promise((r) => { release = r; });
        window.__releaseLoads = () => release();
        const store = {
          settings: JSON.stringify({ muted: false, sfx: 0.3, music: 0.1, use3D: true, hitboxes: false, shake: false, flash: false, rumble: false, techFeed: false }),
          controller: JSON.stringify({ tapJump: false, keyBinds: { attack: ['KeyO'], shortHop: ['KeyJ'] } }),
        };
        window.__hostStore = store;
        window.dpad = {
          version: 2,
          init: async () => ({ version: 2, player: { id: 'u-slow', name: 'Slow' } }),
          player: { get: async () => ({ id: 'u-slow', name: 'Slow' }) },
          requestStats: async () => true,
          saves: {
            // Every load waits for the test to release it, then reads the host copy as it is then.
            load: async (slot) => { await gate; return store[slot] ?? null; },
            save: async (data, slot) => { store[slot] = typeof data === 'string' ? data : JSON.stringify(data); return true; },
          },
        };
      },
    };
    const s = await openFrame({ __initScript: stub });
    // The title screen is clickable while the loads are pending: mute, and turn on Z-jump.
    await s.frame.locator('#btn-mute-title').click();
    await s.frame.locator('#btn-controller-open').click();
    await s.frame.locator('#inp-z-jump').click();
    await s.frame.locator('#btn-controller-back').click();
    await s.frame.evaluate(() => window.__releaseLoads());
    const read = () => s.frame.evaluate(([sk, ck]) => {
      const parse = (v) => { try { return JSON.parse(v); } catch { return null; } };
      return {
        ui: {
          muted: document.getElementById('inp-mute').checked,
          shake: document.getElementById('inp-shake').checked,
          flash: document.getElementById('inp-flash').checked,
          music: Number(document.getElementById('inp-music-vol').value),
          sfx: Number(document.getElementById('inp-sfx-vol').value),
          zJump: document.getElementById('inp-z-jump').checked,
          tapJump: document.getElementById('inp-tap-jump').checked,
        },
        localSettings: parse(localStorage.getItem(sk)),
        localCtrl: parse(localStorage.getItem(ck)),
        hostSettings: parse(window.__hostStore.settings),
        hostCtrl: parse(window.__hostStore.controller),
      };
    }, [SETTINGS_KEY, CTRL_KEY]);
    // Wait for the host copies to settle (saves are spaced 1.6s apart), then check every copy.
    let st = await read();
    for (let i = 0; i < 30 && !(st.hostSettings?.muted === true && st.hostCtrl?.zJump === true); i++) {
      await s.page.waitForTimeout(200);
      st = await read();
    }
    await s.frame.locator('#btn-controller-open').click();
    st = await read();
    const wantSettings = { muted: true, sfx: 0.3, music: 0.1, shake: false, flash: false, rumble: false, techFeed: false };
    for (const [where, got] of [['localStorage', st.localSettings], ['dpad host', st.hostSettings]]) {
      for (const [k, v] of Object.entries(wantSettings)) {
        assert.equal(got?.[k], v, `Settings in ${where}: ${k} should be ${v} after a change during loading, got ${JSON.stringify(got?.[k])} (${JSON.stringify(got)})`);
      }
    }
    assert.deepEqual(
      { muted: st.ui.muted, shake: st.ui.shake, flash: st.ui.flash, music: st.ui.music, sfx: st.ui.sfx },
      { muted: true, shake: false, flash: false, music: 0.1, sfx: 0.3 },
      'Settings screen must show the saved settings plus the mute change');
    for (const [where, got] of [['localStorage', st.localCtrl], ['dpad host', st.hostCtrl]]) {
      assert.equal(got?.tapJump, false, `Controller in ${where}: saved Tap Jump off was reset (${JSON.stringify(got)})`);
      assert.deepEqual(got?.keyBinds?.attack, ['KeyO'], `Controller in ${where}: saved Attack key was reset`);
      assert.equal(got?.zJump, true, `Controller in ${where}: the Z-jump change made during loading was lost`);
    }
    assert.deepEqual({ zJump: st.ui.zJump, tapJump: st.ui.tapJump }, { zJump: true, tapJump: false },
      'Controller screen must show saved Tap Jump off plus the Z-jump change');
    await s.ctx.close();
    console.log('PASS: A setting changed while dpad saves load keeps the other saved settings and controls');
  });
  if (failures.length) throw failures[0];
}

// Wave 6 browser checks: Training Lab Reset Pos state retention, CSS mode chrome sync on match exit,
// Records/Events async race + corrupted clearedEvents sanitization, hidden Results Rematch pad guard,
// and Controller rebind cleanup on screen leave.
async function runWave6BrowserChecks(openFrame) {
  // 1. Training Lab Reset Pos (HUD + Pause) must keep mode=training, picked stage & fighters, speed/CPU/DI, and working Spawn Item.
  {
    const tr = await openFrame();
    await tr.frame.locator('#btn-training').click();
    await tr.page.waitForTimeout(120);
    // Pick Garth for P1 and Captain Pigeon for P2
    await tr.frame.locator('#css-grid .css-tile[data-fighter-id="garth"]').click();
    await tr.frame.locator('#btn-active-port-1').click();
    await tr.frame.locator('#css-grid .css-tile[data-fighter-id="captain-pigeon"]').click();
    await tr.frame.locator('#btn-css-start').click();
    await tr.page.waitForTimeout(120);
    // Pick Final Obligation (2nd stage card)
    await tr.frame.locator('#stage-grid .stage-card').filter({ hasText: 'Final Obligation' }).click();
    await tr.page.waitForTimeout(250);
    await tr.frame.locator('#sel-train-speed').selectOption('0.5');
    await tr.frame.locator('#sel-train-cpu').selectOption('evade');
    await tr.frame.locator('#sel-train-di').selectOption('survival');
    await tr.frame.evaluate(() => {
      const m = window.__BIZARRO_MELEE__.getMatch();
      m.fighters[1].percent = 77;
      m.fighters[0].metalFrames = 300;
    });
    await tr.frame.waitForFunction(() => !document.querySelector('#hud-fighters .hud-card .hud-buffs')?.hidden, null, { timeout: 3000 });
    const buffBeforeReset = await tr.frame.evaluate(() => {
      const el = document.querySelector('#hud-fighters .hud-card .hud-buffs');
      return { hidden: el?.hidden, text: el?.textContent || '' };
    });
    assert.equal(buffBeforeReset.hidden, false, 'METAL buff pill should render before Reset Pos');
    assert.ok(buffBeforeReset.text.includes('METAL'), `Expected METAL pill before Reset Pos, got "${buffBeforeReset.text}"`);
    // Click HUD Reset Pos
    await tr.frame.locator('#btn-hud-reset').click();
    await tr.frame.waitForFunction(() => document.querySelector('#hud-fighters .hud-card .hud-buffs')?.hidden === true, null, { timeout: 3000 });
    const afterHudReset = await tr.frame.evaluate(() => {
      const m = window.__BIZARRO_MELEE__.getMatch();
      const buffEl = document.querySelector('#hud-fighters .hud-card .hud-buffs');
      return {
        mode: m?.mode,
        stageId: m?.stage?.id,
        fighters: m?.fighters?.map((f) => f.fighterId),
        percents: m?.fighters?.map((f) => f.percent),
        stocks: m?.fighters?.[0]?.stocks,
        itemFreq: m?.itemFrequency,
        timeScale: m?.timeScale,
        cpuBehavior: m?.trainingConfig?.cpuBehavior,
        cpuDi: m?.trainingConfig?.cpuDi,
        status: m?.status,
        buffHidden: buffEl?.hidden,
        buffText: buffEl?.textContent || '',
      };
    });
    assert.equal(afterHudReset.buffHidden, true, `HUD Reset Pos must clear and hide stale buff pills (got "${afterHudReset.buffText}")`);
    assert.equal(afterHudReset.buffText, '', `HUD Reset Pos must clear buff pill text (got "${afterHudReset.buffText}")`);
    assert.equal(afterHudReset.mode, 'training', `HUD Reset Pos must stay in training mode, got ${JSON.stringify(afterHudReset)}`);
    assert.equal(afterHudReset.stageId, 'final-obligation', `HUD Reset Pos must keep Final Obligation stage, got ${afterHudReset.stageId}`);
    assert.deepEqual(afterHudReset.fighters, ['garth', 'captain-pigeon'], `HUD Reset Pos must keep picked fighters, got ${JSON.stringify(afterHudReset.fighters)}`);
    assert.deepEqual(afterHudReset.percents, [0, 0], 'HUD Reset Pos must reset damage to 0%');
    assert.equal(afterHudReset.stocks, 99, 'HUD Reset Pos must keep 99 training stocks');
    assert.equal(afterHudReset.itemFreq, 'off', 'HUD Reset Pos must keep random items off');
    assert.equal(afterHudReset.timeScale, 0.5, 'HUD Reset Pos must preserve 0.5x speed');
    assert.equal(afterHudReset.cpuBehavior, 'evade', 'HUD Reset Pos must preserve CPU behavior');
    assert.equal(afterHudReset.cpuDi, 'survival', 'HUD Reset Pos must preserve CPU DI');
    assert.equal(afterHudReset.status, 'playing', 'HUD Reset Pos must remain playing (no READY/GO intro)');

    // Spawn Item must still work after Reset Pos
    await tr.frame.locator('#btn-train-spawn').click();
    await tr.page.waitForTimeout(100);
    const itemsAfterReset = await tr.frame.evaluate(() => window.__BIZARRO_MELEE__.getMatch()?.items?.length || 0);
    assert.ok(itemsAfterReset >= 1, `Spawn Item must still work after Reset Pos (items=${itemsAfterReset})`);

    // Pause -> Reset Pos -> Resume must also preserve Training Lab cleanly
    await tr.frame.locator('#btn-hud-pause').click();
    await tr.page.waitForTimeout(100);
    await tr.frame.locator('#btn-pause-train-reset').click();
    await tr.page.waitForTimeout(100);
    await tr.frame.locator('#btn-pause-resume').click();
    await tr.page.waitForTimeout(150);
    const afterPauseReset = await tr.frame.evaluate(() => {
      const m = window.__BIZARRO_MELEE__.getMatch();
      return { mode: m?.mode, stageId: m?.stage?.id, fighters: m?.fighters?.map((f) => f.fighterId), status: m?.status };
    });
    assert.equal(afterPauseReset.mode, 'training', 'Pause Reset Pos must keep training mode');
    assert.equal(afterPauseReset.stageId, 'final-obligation', 'Pause Reset Pos must keep Final Obligation');
    assert.deepEqual(afterPauseReset.fighters, ['garth', 'captain-pigeon'], 'Pause Reset Pos must keep picked fighters');
    assert.equal(afterPauseReset.status, 'playing', 'Resume after Pause Reset Pos must be playing');
    await tr.ctx.close();
    console.log('PASS: Training Lab Reset Pos (HUD & Pause) preserves mode, stage, fighters, speed/CPU/DI & Spawn Item');
  }

  // 2. Exiting Quick Fight to Character Select after Training or VS Time must restore VS Stock CSS chrome (rules bar, badge, stock chip, infinity time).
  {
    const css = await openFrame();
    // Visit Training Lab first (hides #css-rules-bar and sets badge to TRAINING LAB)
    await css.frame.locator('#btn-training').click();
    await css.page.waitForTimeout(80);
    await css.frame.locator('#btn-css-back').click();
    await css.page.waitForTimeout(80);
    // Launch Quick Fight (VS Stock), then Pause -> Character Select
    await css.frame.locator('#btn-quick-fight').click();
    await css.page.waitForTimeout(150);
    await css.frame.locator('#btn-hud-pause').click();
    await css.page.waitForTimeout(100);
    await css.frame.locator('#btn-pause-css').click();
    await css.page.waitForTimeout(120);
    const afterTrainingQuick = await css.frame.evaluate(() => ({
      screen: window.__BIZARRO_MELEE__.getState().screen,
      badge: document.getElementById('css-mode-badge')?.textContent,
      rulesHidden: document.getElementById('css-rules-bar')?.hidden,
      stocksHidden: document.getElementById('chip-stocks')?.hidden,
      infDisabled: document.querySelector('#sel-time option[value="0"]')?.disabled,
      startText: document.getElementById('btn-css-start')?.textContent,
    }));
    assert.equal(afterTrainingQuick.screen, 'css', 'Pause -> Character Select must open CSS');
    assert.equal(afterTrainingQuick.badge, 'VS STOCK', `CSS badge must be VS STOCK after Quick Fight, got "${afterTrainingQuick.badge}"`);
    assert.equal(afterTrainingQuick.rulesHidden, false, 'VS rules bar must be visible when entering CSS from Quick Fight after Training Lab');
    assert.equal(afterTrainingQuick.stocksHidden, false, 'Stocks chip must be visible in VS Stock');
    assert.equal(afterTrainingQuick.infDisabled, false, 'Infinity time option must be enabled in VS Stock');

    // Now switch to VS Time (hides stocks chip & disables infinity), return to Title -> Quick Fight -> Pause -> CSS
    await css.frame.locator('#sel-vs-rule').selectOption('vs-time');
    await css.page.waitForTimeout(80);
    await css.frame.locator('#btn-css-back').click();
    await css.page.waitForTimeout(80);
    await css.frame.locator('#btn-quick-fight').click();
    await css.page.waitForTimeout(150);
    await css.frame.locator('#btn-hud-pause').click();
    await css.page.waitForTimeout(100);
    await css.frame.locator('#btn-pause-css').click();
    await css.page.waitForTimeout(120);
    const afterTimeQuick = await css.frame.evaluate(() => ({
      badge: document.getElementById('css-mode-badge')?.textContent,
      stocksHidden: document.getElementById('chip-stocks')?.hidden,
      infDisabled: document.querySelector('#sel-time option[value="0"]')?.disabled,
    }));
    assert.equal(afterTimeQuick.badge, 'VS STOCK', `CSS badge must reset to VS STOCK after VS Time -> Quick Fight, got "${afterTimeQuick.badge}"`);
    assert.equal(afterTimeQuick.stocksHidden, false, 'Stocks chip must be visible again after VS Time -> Quick Fight -> CSS');
    assert.equal(afterTimeQuick.infDisabled, false, 'Infinity time option must be re-enabled after VS Time -> Quick Fight -> CSS');
    await css.ctx.close();
    console.log('PASS: Exiting Quick Fight to Character Select restores VS rules bar, mode badge, stocks chip & infinity time');
  }

  // 3. Records async tab-switch race, boot records load refresh on Events screen, and corrupted clearedEvents sanitization.
  {
    const stub = {
      fn: () => {
        let releaseRec;
        const recGate = new Promise((r) => { releaseRec = r; });
        let releaseSlowBoard;
        const slowBoardGate = new Promise((r) => { releaseSlowBoard = r; });
        window.__releaseRec = () => releaseRec();
        window.__releaseSlowBoard = () => releaseSlowBoard();
        window.dpad = {
          version: 2,
          init: async () => ({ version: 2, player: { id: 'u-rec', name: 'Tester' } }),
          player: { get: async () => ({ id: 'u-rec', name: 'Tester' }) },
          requestStats: async () => true,
          saves: {
            load: async (slot) => {
              if (slot === 'records') {
                await recGate;
                return JSON.stringify({
                  matchesWon: 3, kosScored: 12, wavedashes: 5,
                  clearedEvents: ['ev-20xx-mirror', 'ev-20xx-mirror', 'stale-removed-event'],
                });
              }
              return null;
            },
            save: async () => true,
          },
          listLeaderboardEntries: async (id) => {
            if (id === 'homerun-distance') {
              await slowBoardGate;
              return [{ username: 'StaleHomerun', score: 9999, globalRank: 1 }];
            }
            return [{ username: 'FreshTargets', score: 12345, globalRank: 1 }];
          },
        };
      },
    };
    const rec = await openFrame({ __initScript: stub });
    // Open Events screen BEFORE records save resolves
    await rec.frame.locator('#btn-events').click();
    await rec.page.waitForTimeout(80);
    await rec.frame.evaluate(() => window.__releaseRec());
    await rec.frame.waitForFunction(() => document.getElementById('events-progress-pill')?.textContent === '1 / 9 Cleared', null, { timeout: 4000 });
    const evPill = await rec.frame.locator('#events-progress-pill').textContent();
    assert.equal(evPill, '1 / 9 Cleared', `Events screen must refresh after boot records load and sanitize duplicates/invalid IDs (got "${evPill}")`);

    // Open Records -> Home-Run Derby (slow) is auto-requested; switch immediately to Break the Targets (fast), then resolve Home-Run Derby
    await rec.frame.locator('#btn-events-back').click();
    await rec.page.waitForTimeout(80);
    await rec.frame.locator('#btn-leaderboards').click();
    await rec.page.waitForTimeout(60);
    await rec.frame.locator('[data-board="targets-time"]').click();
    await rec.frame.waitForFunction(() => document.getElementById('leaderboard-list')?.textContent?.includes('FreshTargets'), null, { timeout: 3000 });
    await rec.frame.evaluate(() => window.__releaseSlowBoard());
    await rec.page.waitForTimeout(150);
    const lbText = await rec.frame.locator('#leaderboard-list').textContent();
    assert.ok(lbText.includes('FreshTargets') && !lbText.includes('StaleHomerun'),
      `Stale slower leaderboard response must NOT overwrite active tab (got "${lbText}")`);
    await rec.ctx.close();
    console.log('PASS: Records leaderboard tab race prevented, boot records refresh Events live, and invalid clearedEvents sanitized');
  }

  // 4. Hidden Results Rematch button ignores Gamepad Start + Controller rebind cancels when leaving Controller screen.
  {
    const ui = await openFrame();
    await ui.frame.evaluate(() => {
      const buttons = Array.from({ length: 16 }, () => ({ pressed: false, value: 0 }));
      window.__mockStartPad = {
        index: 0, connected: true, mapping: 'standard', id: 'Xbox Wireless Controller (STANDARD GAMEPAD)',
        axes: [0, 0, 0, 0], buttons,
      };
      Object.defineProperty(navigator, 'getGamepads', {
        value: () => [window.__mockStartPad, null, null, null],
        configurable: true,
      });
    });
    await ui.frame.evaluate(() => {
      window.__BIZARRO_MELEE__.startQuickMatch();
      const m = window.__BIZARRO_MELEE__.getMatch();
      m.status = 'ended';
      m.winnerPort = 0;
      window.__BIZARRO_MELEE__.showResults();
      // Simulate aborted/guest Results where Rematch is hidden
      document.getElementById('btn-results-rematch').hidden = true;
    });
    // Wait past the 1s Results mash lock
    await ui.page.waitForTimeout(1150);
    await ui.frame.evaluate(() => { window.__mockStartPad.buttons[9] = { pressed: true, value: 1 }; });
    await ui.page.waitForTimeout(160);
    await ui.frame.evaluate(() => { window.__mockStartPad.buttons[9] = { pressed: false, value: 0 }; });
    const screenAfterHiddenStart = await ui.frame.evaluate(() => window.__BIZARRO_MELEE__.getState().screen);
    assert.equal(screenAfterHiddenStart, 'results', `Gamepad Start must NOT fire hidden #btn-results-rematch (screen="${screenAfterHiddenStart}")`);

    // Open Controller screen, start rebinding Attack, leave screen via openScreen('title'), return -> listening state must be cleared
    await ui.frame.evaluate(() => window.__BIZARRO_MELEE__.openScreen('controller'));
    await ui.page.waitForTimeout(80);
    await ui.frame.locator('#ctrl-rebind-list button[data-rebind-action="attack"]').click();
    await ui.page.waitForTimeout(60);
    assert.ok(await ui.frame.locator('#ctrl-rebind-list button[data-rebind-action="attack"]').evaluate((el) => el.classList.contains('listening')),
      'Attack rebind button should enter listening state');
    await ui.frame.evaluate(() => window.__BIZARRO_MELEE__.openScreen('title'));
    await ui.page.waitForTimeout(60);
    await ui.frame.evaluate(() => window.__BIZARRO_MELEE__.openScreen('controller'));
    await ui.page.waitForTimeout(80);
    const stillListening = await ui.frame.locator('#ctrl-rebind-list button.listening').count();
    assert.equal(stillListening, 0, 'Leaving Controller screen must cancel pending rebind listening state');
    await ui.ctx.close();
    console.log('PASS: Hidden Results Rematch ignores Gamepad Start; leaving Controller screen cancels pending rebind');
  }
}

function loadPlaywright() {
  const candidates = [
    process.env.PLAYWRIGHT_MODULE,
    'playwright',
  ].filter(Boolean);
  for (const mod of candidates) {
    try {
      return require(mod);
    } catch {}
  }
  return null;
}

async function runBrowserProof() {
  console.log('\n--- 2. dpad.games ZIP Build & Sandbox Browser Proof ---');
  cp.execFileSync('python3', [path.join(ROOT, 'scripts', 'build-dpad.py'), ZIP_PATH], { stdio: 'inherit' });
  assert.ok(fs.existsSync(ZIP_PATH), 'dpad ZIP must exist');

  const pw = loadPlaywright();
  if (!pw) {
    console.log('SKIP: Playwright not available in this environment');
    return;
  }

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const extractDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bizarro-melee-unzip-'));
  cp.execFileSync('unzip', ['-q', ZIP_PATH, '-d', extractDir]);

  let hostUrl = '';
  let gameUrl = '';

  const gameServer = http.createServer((req, res) => {
    let pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    const legacy = pathname.startsWith('/legacy/');
    if (legacy) pathname = pathname.slice(7);
    if (pathname === '/') pathname = '/index.html';
    const file = path.join(extractDir, decodeURIComponent(pathname));
    if (!file.startsWith(extractDir + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    const ext = path.extname(file).toLowerCase();
    const mime = {
      '.html': 'text/html; charset=utf-8',
      '.js': 'application/javascript; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.svg': 'image/svg+xml',
      '.json': 'application/json',
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.webp': 'image/webp',
      '.glb': 'model/gltf-binary',
    }[ext] || 'application/octet-stream';

    res.setHeader('Content-Type', mime);
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader(
      'Content-Security-Policy',
      `sandbox ${legacy ? LEGACY_SANDBOX : PER_GAME_SANDBOX}; default-src 'self' blob: data:; script-src 'self' blob: 'unsafe-inline'; style-src 'self' blob: data: 'unsafe-inline'; connect-src 'self' blob: data:; frame-src 'self' blob: data:; object-src 'none'; frame-ancestors ${hostUrl}; form-action 'none'; base-uri 'self'`
    );
    res.end(fs.readFileSync(file));
  });

  const hostServer = http.createServer((req, res) => {
    const legacy = req.url.includes('legacy');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>dpad sandbox proof</title><style>html,body{margin:0;width:100%;height:100%;background:#090914}iframe{width:100%;height:100%;border:0;display:block}</style></head><body><iframe title="Bizarro Melee" src="${gameUrl}/${legacy ? 'legacy/' : ''}index.html" sandbox="${legacy ? LEGACY_SANDBOX : PER_GAME_SANDBOX}" allow="gamepad" referrerpolicy="no-referrer"></iframe></body></html>`);
  });

  const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${s.address().port}`)));
  hostUrl = await listen(hostServer);
  gameUrl = await listen(gameServer);

  const gpu = process.platform === 'darwin' ? ['--enable-gpu', '--ignore-gpu-blocklist', '--use-angle=metal'] : [];
  const browser = await pw.chromium.launch({ headless: true, args: gpu });
  const errors = [];
  const externalRequests = [];

  async function openFrame(options = {}, denyStorage = false, legacy = false) {
    const { __initScript, ...ctxOptions } = options;
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 }, ...ctxOptions });
    if (__initScript) await ctx.addInitScript(__initScript.fn, __initScript.arg);
    if (denyStorage) {
      await ctx.addInitScript(() => {
        Object.defineProperty(window, 'localStorage', {
          get() { throw new DOMException('Storage denied', 'SecurityError'); },
        });
      });
    }
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
    page.on('console', (msg) => { if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`); });
    page.on('request', (req) => {
      const u = req.url();
      if (!u.startsWith(hostUrl) && !u.startsWith(gameUrl) && !u.startsWith('data:') && !u.startsWith('blob:')) {
        externalRequests.push(u);
      }
    });
    // Isolate automated Playwright verification from any physical controllers connected to the host Mac
    await ctx.addInitScript(() => {
      if (typeof navigator.getGamepads === 'function') {
        const orig = navigator.getGamepads.bind(navigator);
        Object.defineProperty(navigator, 'getGamepads', {
          value: () => { try { orig(); } catch {} return [null, null, null, null]; },
          configurable: true,
        });
      }
    });
    await page.goto(hostUrl + (legacy ? '/?legacy' : '/'));
    await page.waitForTimeout(600);
    const frame = page.frames().find((f) => f.url().startsWith(gameUrl));
    assert.ok(frame, 'Game iframe did not load');
    await frame.waitForFunction(() => Boolean(window.__BIZARRO_MELEE__), { timeout: 10000 });
    return { ctx, page, frame };
  }

  try {
    await runControllerScreenBrowserChecks(openFrame, gameUrl);
    await runWave5BrowserChecks(openFrame);
    await runWave6BrowserChecks(openFrame);

    // A. Desktop 1280x720 flow: Title -> CSS (28 fighters) -> Match -> Controls -> Pause -> Training Hitboxes
    const desk = await openFrame();
    await desk.page.waitForTimeout(500);
    await desk.page.screenshot({ path: path.join(OUT_DIR, '01-title.png') });
    console.log('PASS: Title screen loaded in cross-origin dpad sandbox');

    // Open Title and verify native Gamepad API availability + Bluetooth Gamepad menu navigation (Title -> CSS -> Title + held-Start Quick Fight)
    const padNavResult = await desk.frame.evaluate(async () => {
      // [F9] Verify native navigator.getGamepads() access BEFORE installing mock
      const nativeGetGamepads = typeof navigator.getGamepads === 'function';
      let nativeAccessible = false;
      try {
        if (nativeGetGamepads) {
          const nativeList = navigator.getGamepads();
          nativeAccessible = nativeList != null && typeof nativeList.length === 'number';
        }
      } catch {
        nativeAccessible = false;
      }

      const state = { pressed: [], axes: [0, 0, 0, 0] };
      const mkPad = () => ({
        index: 0, connected: true, mapping: 'standard',
        id: 'Xbox Wireless Controller (STANDARD GAMEPAD Vendor: 045e Product: 0b13)',
        axes: state.axes,
        buttons: Array.from({ length: 16 }, (_, i) => ({
          pressed: state.pressed.includes(i),
          value: state.pressed.includes(i) ? 1 : 0,
        })),
      });
      const origGet = navigator.getGamepads?.bind(navigator);
      Object.defineProperty(navigator, 'getGamepads', { value: () => [mkPad()], configurable: true });
      const waitFrames = (n = 2) => new Promise((r) => {
        let left = n;
        const step = () => (--left <= 0 ? r() : requestAnimationFrame(step));
        requestAnimationFrame(step);
      });
      const waitUntil = async (fn, ms = 1500) => {
        const end = performance.now() + ms;
        while (!fn() && performance.now() < end) await waitFrames(1);
      };
      try {
        // Reset title focus after installing mock so any physical hardware gamepad on the host machine doesn't pre-shift focus
        window.__BIZARRO_MELEE__.openScreen('title');
        // Connecting a gamepad immediately highlights default (Quick Fight); first D-pad Right (15) moves to VS Mode
        await waitUntil(() => document.querySelector('.pad-focus')?.id === 'btn-quick-fight');
        const firstFocus = document.querySelector('.pad-focus')?.id || '';
        state.pressed = [15]; await waitUntil(() => document.querySelector('.pad-focus')?.id === 'btn-vs-mode'); state.pressed = []; await waitFrames(2);
        const secondFocus = document.querySelector('.pad-focus')?.id || '';
        const hintVisible = !document.getElementById('pad-hint-bar')?.hidden;
        // Press A (0) on VS Mode -> must enter CSS
        state.pressed = [0]; await waitUntil(() => window.__BIZARRO_MELEE__.getState().screen === 'css'); state.pressed = []; await waitFrames(2);
        const cssScreen = window.__BIZARRO_MELEE__.getState().screen;
        // Press B (1) on CSS -> must return cleanly to Title
        state.pressed = [1]; await waitUntil(() => window.__BIZARRO_MELEE__.getState().screen === 'title'); state.pressed = []; await waitFrames(2);
        const backScreen = window.__BIZARRO_MELEE__.getState().screen;
        // [F1] Hold Start (9) on Title -> must launch Quick Fight and NOT immediately pause!
        state.pressed = [9];
        await waitUntil(() => window.__BIZARRO_MELEE__.getState().screen === 'match');
        await waitFrames(4);
        const launchScreenWhileStartHeld = window.__BIZARRO_MELEE__.getState().screen;
        const launchStatusWhileStartHeld = window.__BIZARRO_MELEE__.getMatch()?.status || '';
        state.pressed = []; await waitFrames(2);
        window.__BIZARRO_MELEE__.openScreen('title');
        await waitFrames(2);
        return {
          nativeGetGamepads,
          nativeAccessible,
          firstFocus,
          secondFocus,
          hintVisible,
          cssScreen,
          backScreen,
          launchScreenWhileStartHeld,
          launchStatusWhileStartHeld,
        };
      } finally {
        if (origGet) Object.defineProperty(navigator, 'getGamepads', { value: origGet, configurable: true });
      }
    });
    assert.ok(padNavResult.nativeGetGamepads && padNavResult.nativeAccessible, 'Native Gamepad API must be accessible in dpad sandbox');
    assert.equal(padNavResult.firstFocus, 'btn-quick-fight', 'First gamepad nav focus should land on Quick Fight');
    assert.equal(padNavResult.secondFocus, 'btn-vs-mode', 'D-Pad Right should move focus from Quick Fight to VS Mode');
    assert.ok(padNavResult.hintVisible, 'Gamepad hint bar should appear when a controller is connected');
    assert.equal(padNavResult.cssScreen, 'css', 'Gamepad A on VS Mode should open CSS');
    assert.equal(padNavResult.backScreen, 'title', 'Gamepad B on CSS should return to Title');
    assert.equal(padNavResult.launchScreenWhileStartHeld, 'match', 'Held Start on Title should launch match without pausing');
    assert.notEqual(padNavResult.launchStatusWhileStartHeld, 'paused', 'Held Start must not immediately pause newly launched match');
    console.log('PASS: Bluetooth Gamepad API + Title->CSS->Title + held-Start launch verified');

    // Keyboard menu navigation check (focus iframe -> ArrowRight -> VS Mode -> Enter -> CSS -> Escape -> Title)
    await desk.frame.locator('.game-title').click();
    await desk.frame.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    await desk.page.keyboard.press('ArrowRight');
    await desk.frame.waitForFunction(() => Boolean(document.querySelector('.pad-focus')?.id), null, { timeout: 3000 });
    const kbFocused = await desk.frame.evaluate(() => document.querySelector('.pad-focus')?.id || '');
    await desk.page.keyboard.press('Enter');
    await desk.frame.waitForFunction(() => window.__BIZARRO_MELEE__.getState().screen === 'css', null, { timeout: 3000 });
    const kbCss = await desk.frame.evaluate(() => window.__BIZARRO_MELEE__.getState().screen);
    await desk.page.keyboard.press('Escape');
    await desk.frame.waitForFunction(() => window.__BIZARRO_MELEE__.getState().screen === 'title', null, { timeout: 3000 });
    const kbBack = await desk.frame.evaluate(() => window.__BIZARRO_MELEE__.getState().screen);
    assert.equal(kbFocused, 'btn-vs-mode', `Keyboard ArrowRight should focus btn-vs-mode, got "${kbFocused}"`);
    assert.equal(kbCss, 'css', `Keyboard Enter on VS Mode should open CSS, got "${kbCss}"`);
    assert.equal(kbBack, 'title', `Keyboard Escape on CSS should return to Title, got "${kbBack}"`);
    console.log('PASS: Keyboard menu navigation (Arrows + Enter + Escape) verified');

    // Tab + arrows share one focus: the gold menu ring and browser focus stay on the same control,
    // and Enter activates that control (not a different one Tab left focused).
    {
      const kf = await openFrame();
      const focusState = () => kf.frame.evaluate(() => {
        const rings = Array.from(document.querySelectorAll('.pad-focus'));
        const a = document.activeElement;
        return {
          screen: window.__BIZARRO_MELEE__.getState().screen,
          mode: window.__BIZARRO_MELEE__.getState().mode,
          rings: rings.map((el) => el.id),
          active: a && a !== document.body ? a.id : '',
        };
      });
      const press = async (key) => {
        await kf.page.keyboard.press(key);
        await kf.frame.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
        return focusState();
      };
      const assertOneFocus = (s, step) => {
        assert.equal(s.rings.length, 1, `${step}: expected exactly one menu ring, got ${JSON.stringify(s.rings)}`);
        assert.equal(s.active, s.rings[0], `${step}: browser focus (${s.active || 'body'}) must be on the ringed control (${s.rings[0]})`);
      };

      await kf.frame.locator('.game-title').click();
      await kf.page.waitForTimeout(60);
      let s = await focusState();
      for (let i = 0; i < 12 && s.active !== 'btn-vs-mode'; i++) s = await press('Tab');
      assert.equal(s.active, 'btn-vs-mode', 'Tab should reach the VS Mode button');
      s = await press('ArrowDown');
      s = await press('ArrowDown');
      assertOneFocus(s, 'Title Tab -> Down -> Down');
      assert.notEqual(s.rings[0], 'btn-vs-mode', 'Arrow keys should move off VS Mode');
      s = await press('Tab');
      assertOneFocus(s, 'Title arrows -> Tab');
      s = await press('ArrowUp');
      assertOneFocus(s, 'Title Tab -> Up');
      assert.equal(s.rings[0], 'btn-targets', `Expected ring on Break the Targets at 1280x720, got ${s.rings[0]}`);
      s = await press('Enter');
      assert.equal(s.screen, 'css', 'Enter should open Character Select');
      assert.equal(s.mode, 'targets', `Enter must open the ringed mode (Break the Targets), got "${s.mode}"`);

      // Mouse-click Pause leaves browser focus on the HUD button behind the menu. Arrows + Enter must still work.
      await kf.frame.evaluate(() => window.__BIZARRO_MELEE__.startQuickMatch());
      await kf.page.waitForTimeout(1500);
      await kf.frame.locator('#btn-hud-pause').click();
      await kf.page.waitForTimeout(200);
      s = await focusState();
      assert.equal(s.screen, 'pause', 'HUD Pause click should open the pause menu');
      s = await press('ArrowDown');
      assertOneFocus(s, 'Pause (after mouse click) -> Down');
      assert.equal(s.rings[0], 'btn-pause-restart', `Down from Resume should ring Restart, got ${s.rings[0]}`);
      s = await press('Enter');
      assert.equal(s.screen, 'match', `Enter on ringed Restart Match must restart, but screen is "${s.screen}"`);

      // Settings checkbox reached with Tab: Enter toggles it once, and a held Enter does not repeat.
      await kf.frame.evaluate(() => window.__BIZARRO_MELEE__.openScreen('settings'));
      await kf.page.waitForTimeout(250);
      s = await focusState();
      for (let i = 0; i < 12 && s.active !== 'inp-mute'; i++) s = await press('Tab');
      assert.equal(s.active, 'inp-mute', 'Tab should reach the Mute checkbox');
      const muted = () => kf.frame.evaluate(() => document.getElementById('inp-mute').checked);
      const mute0 = await muted();
      await press('Enter');
      const mute1 = await muted();
      assert.equal(mute1, !mute0, 'Enter on a Tab-focused checkbox should toggle it');
      await kf.page.keyboard.down('Enter');
      await kf.page.waitForTimeout(700);
      await kf.page.keyboard.up('Enter');
      await kf.page.waitForTimeout(120);
      assert.equal(await muted(), mute0, 'Holding Enter should toggle the checkbox exactly once');
      await kf.ctx.close();
      console.log('PASS: Tab and arrow keys share one menu focus; Enter activates the ringed control (title, pause, settings)');
    }

    // Open CSS and check 28 fighter cards
    await desk.frame.evaluate(() => window.__BIZARRO_MELEE__.openScreen('css'));
    await desk.page.waitForTimeout(400);
    const cssTiles = await desk.frame.locator('[data-fighter-id]').count();
    assert.equal(cssTiles, 28, `Expected 28 fighter tiles in CSS, found ${cssTiles}`);
    await desk.page.screenshot({ path: path.join(OUT_DIR, '02-css.png') });
    console.log('PASS: Character Select renders all 28 Bizarro fighters');

    // Open Controller & Combo Lab modal and verify live diagnostics canvas
    await desk.frame.evaluate(() => window.__BIZARRO_MELEE__.openScreen('controller'));
    await desk.page.waitForTimeout(300);
    await desk.page.screenshot({ path: path.join(OUT_DIR, '08-controller.png') });
    console.log('PASS: Controller Config & Combo Lab renders cleanly');

    // Open Bizarro Events modal and verify all 9 Event Matches
    await desk.frame.evaluate(() => window.__BIZARRO_MELEE__.openScreen('events'));
    await desk.page.waitForTimeout(300);
    const eventCards = await desk.frame.locator('.event-card').count();
    assert.equal(eventCards, 9, `Expected 9 event cards, found ${eventCards}`);
    await desk.page.screenshot({ path: path.join(OUT_DIR, '09-events.png') });
    console.log('PASS: Bizarro Event Matches renders all 9 challenge scenarios');

    // Open Stage Select and check all 29 stages
    await desk.frame.evaluate(() => window.__BIZARRO_MELEE__.openScreen('stage'));
    await desk.page.waitForTimeout(450);
    const stageCards = await desk.frame.locator('.stage-card').count();
    assert.equal(stageCards, 29, `Expected 29 stage cards, found ${stageCards}`);
    await desk.page.screenshot({ path: path.join(OUT_DIR, '07-stages.png') });
    console.log('PASS: Stage Select renders all 29 Bizarro stages with 3D thumbnails');

    // Return to Title, click Quick Fight (real user gesture & iframe focus), wait for intro -> playing
    await desk.frame.locator('#btn-stage-back').click();
    await desk.frame.locator('#btn-css-back').click();
    await desk.frame.locator('#btn-quick-fight').click();
    await desk.frame.waitForFunction(() => window.__BIZARRO_MELEE__.getMatch()?.status === 'playing', { timeout: 6000 });
    const before = await desk.frame.evaluate(() => {
      const m = window.__BIZARRO_MELEE__.getMatch();
      return { status: m?.status, frame: m?.frame, x: m?.fighters?.[0]?.x ?? 0 };
    });
    await desk.page.keyboard.down('KeyD');
    await desk.page.waitForTimeout(450);
    await desk.page.keyboard.up('KeyD');
    await desk.page.keyboard.press('KeyJ');
    await desk.page.waitForTimeout(250);
    const after = await desk.frame.evaluate(() => {
      const m = window.__BIZARRO_MELEE__.getMatch();
      return { status: m?.status, frame: m?.frame, x: m?.fighters?.[0]?.x ?? 0 };
    });
    assert.ok(after.frame > before.frame + 10, 'Game simulation advances smoothly');
    assert.ok(Math.abs(after.x - before.x) > 5, `Keyboard input moves P1 fighter (before=${before.x}, after=${after.x})`);
    await desk.page.screenshot({ path: path.join(OUT_DIR, '03-battle.png') });
    console.log('PASS: Live match renders and responds to keyboard controls');

    // Enable hitboxes screenshot
    await desk.frame.evaluate(() => window.__BIZARRO_MELEE__.setHitboxes(true));
    await desk.page.keyboard.press('KeyK');
    await desk.page.waitForTimeout(200);
    await desk.page.screenshot({ path: path.join(OUT_DIR, '04-hitboxes.png') });

    // Pause with Escape
    await desk.page.keyboard.press('Escape');
    await desk.page.waitForTimeout(200);
    const pausedState = await desk.frame.evaluate(() => window.__BIZARRO_MELEE__.getMatch()?.status);
    assert.equal(pausedState, 'paused', 'Escape should pause active match');
    console.log('PASS: Escape pauses match cleanly');

    // Verify 3D WebGL active & Break the Targets mode
    const gfxMode = await desk.frame.evaluate(() => window.__BIZARRO_MELEE__.getState().gfx);
    console.log('INFO: Active renderer mode =', gfxMode);
    await desk.frame.evaluate(() => window.__BIZARRO_MELEE__.startMode('targets'));
    await desk.page.waitForTimeout(700);
    await desk.page.screenshot({ path: path.join(OUT_DIR, '06-targets.png') });
    console.log('PASS: Break the Targets mode renders cleanly');

    // Verify Training Lab toolbar + on-demand item spawning + CPU/DI selectors + telemetry
    await desk.frame.evaluate(() => window.__BIZARRO_MELEE__.startMode('training', 'puddle-of-insomnia'));
    await desk.frame.waitForFunction(() => window.__BIZARRO_MELEE__.getMatch()?.status === 'playing', { timeout: 6000 });
    const spawned = await desk.frame.evaluate(() => Boolean(window.__BIZARRO_MELEE__.spawnTrainingItem('alarm_omb')));
    assert.ok(spawned, 'Training Lab should spawn items on demand');
    const trainUi = await desk.frame.evaluate(() => {
      window.__BIZARRO_MELEE__.setTrainingConfig({ cpuBehavior: 'shield', cpuDi: 'survival' });
      const m = window.__BIZARRO_MELEE__.getMatch();
      return {
        cfg: m?.trainingConfig,
        telText: document.getElementById('train-telemetry')?.textContent || '',
      };
    });
    assert.equal(trainUi.cfg?.cpuBehavior, 'shield', 'Training Lab CPU behavior selector must update match.trainingConfig');
    assert.equal(trainUi.cfg?.cpuDi, 'survival', 'Training Lab CPU DI selector must update match.trainingConfig');
    assert.ok(trainUi.telText.includes('ADV'), `Training Lab telemetry pill should display ADV, got "${trainUi.telText}"`);
    await desk.page.waitForTimeout(400);
    await desk.page.screenshot({ path: path.join(OUT_DIR, '10-training.png') });
    console.log('PASS: Training Lab toolbar, CPU/DI controls, telemetry & on-demand item spawn verified');

    // Event 8 (3P Boss HUD specificity) check: ALL 3 cards must have 0px name overflow at 1280x720
    await desk.frame.evaluate(() => window.__BIZARRO_MELEE__.startEvent('ev-final-audit'));
    await desk.frame.waitForFunction(() => window.__BIZARRO_MELEE__.getMatch()?.status === 'playing', null, { timeout: 6000 });
    const bossHudCards = await desk.frame.evaluate(() =>
      Array.from(document.querySelectorAll('#hud-fighters .hud-card')).map((card) => {
        const nameEl = card.querySelector('.hud-card-name');
        return {
          isBoss: card.classList.contains('hud-card-boss'),
          cardW: Math.round(card.getBoundingClientRect().width),
          text: nameEl?.textContent || '',
          overflowPx: nameEl ? Math.round(nameEl.scrollWidth - nameEl.clientWidth) : -1,
        };
      })
    );
    assert.equal(bossHudCards.length, 3, 'Expected 3 HUD cards in Event 8');
    for (const c of bossHudCards) {
      assert.ok(c.overflowPx <= 4, `Event 8 HUD card name truncated: ${JSON.stringify(c)}`);
    }
    console.log(`PASS: Event 8 3P HUD readable (${bossHudCards.map((c) => `${c.text} ${c.cardW}px`).join(' | ')})`);

    // Event 9 (Palace Inspection: P1 vs Sadaam Insane & Atticus Khomeini on Foreclosed Castle)
    await desk.frame.evaluate(() => window.__BIZARRO_MELEE__.startEvent('ev-palace-inspection'));
    await desk.frame.waitForFunction(() => window.__BIZARRO_MELEE__.getMatch()?.status === 'playing', null, { timeout: 6000 });
    const ev9Info = await desk.frame.evaluate(() => {
      const m = window.__BIZARRO_MELEE__.getMatch();
      return {
        stageId: m?.stage?.id,
        fighters: m?.fighters?.map((f) => f.fighterId) || [],
        teams: m?.fighters?.map((f) => f.team) || [],
      };
    });
    assert.equal(ev9Info.stageId, 'foreclosed-castle', `Event 9 must load Foreclosed Castle, got ${ev9Info.stageId}`);
    assert.ok(ev9Info.fighters.includes('sadaam-insane') && ev9Info.fighters.includes('atticus-khomeini'),
      `Event 9 must pit P1 against Sadaam Insane & Atticus Khomeini, got ${JSON.stringify(ev9Info.fighters)}`);
    await desk.page.waitForTimeout(400);
    await desk.page.screenshot({ path: path.join(OUT_DIR, '14-event9-despots.png') });
    console.log('PASS: Event 9 (Palace Inspection) loads cleanly with Sadaam Insane & Atticus Khomeini');

    // 2D fallback HUD clearance check at 1280x720 4P
    await desk.frame.evaluate(() => {
      const cb = document.getElementById('inp-3d');
      if (cb && cb.checked) { cb.checked = false; cb.dispatchEvent(new Event('change', { bubbles: true })); }
      window.__BIZARRO_MELEE__.setTeamBattle(false, 4);
      window.__BIZARRO_MELEE__.startMode('vs-stock', 'arguefield');
    });
    await desk.frame.waitForFunction(() => window.__BIZARRO_MELEE__.getState().gfx === '2d' && window.__BIZARRO_MELEE__.getMatch()?.status === 'playing', null, { timeout: 6000 });
    await desk.page.waitForTimeout(350);
    await desk.page.screenshot({ path: path.join(OUT_DIR, '13-2d-4p.png') });
    await desk.frame.evaluate(() => {
      const cb = document.getElementById('inp-3d');
      if (cb && !cb.checked) { cb.checked = true; cb.dispatchEvent(new Event('change', { bubbles: true })); }
    });
    console.log('PASS: 2D fallback 4P camera renders cleanly');

    // Verify VS Time Battle natural tie -> Sudden Death (300% + HUD banner) -> real KO -> Results Podium
    await desk.frame.evaluate(() => {
      window.__BIZARRO_MELEE__.startMode('vs-time', 'fiveside-skyscrapers');
    });
    await desk.frame.waitForFunction(() => window.__BIZARRO_MELEE__.getMatch()?.status === 'playing', null, { timeout: 8000 });
    await desk.frame.evaluate(() => {
      const m = window.__BIZARRO_MELEE__.getMatch();
      // Ensure a tied 0-0 score right at timeout so physics naturally triggers Sudden Death
      for (const f of m.fighters) { f.kos = 0; f.falls = 0; }
      m.timeLeftFrames = 2;
    });
    await desk.frame.waitForFunction(() => {
      const m = window.__BIZARRO_MELEE__.getMatch();
      return Boolean(m?.suddenDeath && m.fighters.every((f) => f.percent >= 300));
    }, null, { timeout: 8000 });
    const sdBanner = await desk.frame.locator('#hud-banner').textContent();
    assert.ok(sdBanner && sdBanner.includes('SUDDEN DEATH'), `Expected Sudden Death banner, got "${sdBanner}"`);
    // Resolve a real KO through the live match loop (send P2 past right blastzone)
    await desk.frame.evaluate(() => {
      const m = window.__BIZARRO_MELEE__.getMatch();
      const p2 = m.fighters[1];
      p2.x = m.stage.blastzones.right + 120;
      p2.vx = 40;
    });
    await desk.frame.waitForFunction(() => window.__BIZARRO_MELEE__.getState().screen === 'results', null, { timeout: 10000 });
    await desk.page.waitForTimeout(450);
    const resWinner = await desk.frame.locator('#results-winner').textContent();
    assert.ok(resWinner && resWinner.includes('WINS'), `Expected real winner on Results screen, got "${resWinner}"`);
    // Verify Results action buttons (Rematch, CSS, Title) are fully inside the 1280x720 viewport
    const podiumBounds = await desk.frame.evaluate(() => {
      const ids = ['btn-results-rematch', 'btn-results-css', 'btn-results-title'];
      return ids.map((id) => {
        const r = document.getElementById(id)?.getBoundingClientRect();
        return { id, top: r?.top ?? -1, bottom: r?.bottom ?? 9999, height: r?.height ?? 0 };
      });
    });
    for (const b of podiumBounds) {
      assert.ok(b.height > 20 && b.top >= 0 && b.bottom <= 720,
        `Results action button ${b.id} clipped outside 720p viewport: ${JSON.stringify(b)}`);
    }
    await desk.page.screenshot({ path: path.join(OUT_DIR, '11-podium.png') });
    console.log('PASS: Natural Time Tie -> Sudden Death 300% -> Real KO -> 3D Victory Podium (buttons unclipped) verified');
    await desk.ctx.close();

    // B. Mobile portrait 390x844: Title unclipped + 4P match touch controls do not overlap HUD
    const mob = await openFrame({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    const titleMuteRect = await mob.frame.evaluate(() => {
      const r = document.getElementById('btn-mute-title')?.getBoundingClientRect();
      return r ? { top: r.top, bottom: r.bottom } : null;
    });
    assert.ok(titleMuteRect && titleMuteRect.bottom <= 844,
      `Portrait Title footer clipped off 390x844 viewport: ${JSON.stringify(titleMuteRect)}`);
    await mob.frame.evaluate(() => {
      window.__BIZARRO_MELEE__.setTeamBattle(false, 4);
      window.__BIZARRO_MELEE__.startMode('vs-stock', 'arguefield');
    });
    await mob.page.waitForTimeout(1000);
    const mobOverlap = await mob.frame.evaluate(() => {
      const cards = Array.from(document.querySelectorAll('#hud-fighters .hud-card')).map((el) => el.getBoundingClientRect());
      const btns = Array.from(document.querySelectorAll('#touch-controls .touch-btn')).map((el) => ({
        lbl: el.textContent,
        r: el.getBoundingClientRect(),
      }));
      const overlaps = [];
      for (const c of cards) {
        for (const b of btns) {
          if (b.r.width <= 0) continue;
          const ox = Math.min(c.right, b.r.right) - Math.max(c.left, b.r.left);
          const oy = Math.min(c.bottom, b.r.bottom) - Math.max(c.top, b.r.top);
          if (ox > 2 && oy > 2) overlaps.push({ btn: b.lbl, ox, oy });
        }
      }
      return overlaps;
    });
    assert.equal(mobOverlap.length, 0, `Portrait 4P touch buttons overlap HUD cards: ${JSON.stringify(mobOverlap)}`);
    await mob.page.screenshot({ path: path.join(OUT_DIR, '05-mobile.png') });
    // Verify Event 8 Boss HUD fits inside 390x844 portrait viewport without right-edge clipping
    await mob.frame.evaluate(() => window.__BIZARRO_MELEE__.startEvent('ev-final-audit'));
    await mob.page.waitForTimeout(600);
    const mobBossRect = await mob.frame.evaluate(() => {
      const r = document.querySelector('#hud-fighters .hud-card-boss')?.getBoundingClientRect();
      return r ? { left: Math.round(r.left), right: Math.round(r.right), width: Math.round(r.width) } : null;
    });
    assert.ok(mobBossRect && mobBossRect.left >= 0 && mobBossRect.right <= 390,
      `Portrait Event 8 Boss HUD clipped off 390px viewport: ${JSON.stringify(mobBossRect)}`);
    await mob.ctx.close();
    console.log(`PASS: Mobile 390x844 portrait Title + 4P HUD/touch + Event 8 Boss HUD (${mobBossRect.width}px) verified`);

    // B1. Portrait phones: the 3D camera frames fighters above the fighter cards, not behind them.
    // On 360x640 and 375x667 the cards used to cover 3 of 4 fighters standing on the main stage.
    for (const [pw, ph, dpr] of [[360, 640, 1], [375, 667, 3], [390, 844, 1]]) {
      const por = await openFrame({ viewport: { width: pw, height: ph }, hasTouch: true, isMobile: true, deviceScaleFactor: dpr });
      await por.frame.evaluate(() => {
        window.__BIZARRO_MELEE__.setTeamBattle(false, 4);
        window.__BIZARRO_MELEE__.startMode('vs-stock', 'arguefield');
      });
      await por.frame.waitForFunction(() => {
        const m = window.__BIZARRO_MELEE__.getMatch();
        return m?.status === 'playing' && m.fighters.every((f) => f.grounded);
      }, null, { timeout: 10000 });
      // Freeze the sim (rendering continues) with all four fighters standing at their spawns,
      // then let the camera settle so the check does not depend on CPU movement.
      await por.frame.evaluate(() => { window.__BIZARRO_MELEE__.getMatch().status = 'paused'; });
      await por.page.waitForTimeout(1800);
      const framing = await por.frame.evaluate(() => {
        const hudTop = document.querySelector('#screen-hud .hud-top').getBoundingClientRect().bottom;
        const cards = [...document.querySelectorAll('#hud-fighters .hud-card')].map((el) => el.getBoundingClientRect());
        const boxes = window.__BIZARRO_MELEE__.getFighterScreenBoxes();
        const hits = [];
        for (const b of boxes) {
          for (const c of cards) {
            const ox = Math.min(b.right, c.right) - Math.max(b.left, c.left);
            const oy = Math.min(b.bottom, c.bottom) - Math.max(b.top, c.top);
            if (ox > 2 && oy > 2) hits.push({ port: b.port, ox: Math.round(ox), oy: Math.round(oy) });
          }
          if (b.top < hudTop - 2) hits.push({ port: b.port, aboveHudTop: Math.round(hudTop - b.top) });
        }
        return {
          hits,
          cardTop: Math.round(Math.min(...cards.map((c) => c.top))),
          minHeight: Math.round(Math.min(...boxes.map((b) => b.bottom - b.top))),
          gfx: window.__BIZARRO_MELEE__.getState().gfx,
        };
      });
      await por.page.screenshot({ path: path.join(OUT_DIR, `05b-portrait-framing-${pw}x${ph}.png`) });
      await por.ctx.close();
      assert.equal(framing.gfx, '3d', `Portrait framing check expected the 3D renderer at ${pw}x${ph}`);
      assert.equal(framing.hits.length, 0,
        `Portrait ${pw}x${ph}: fighters hidden behind HUD cards (top ${framing.cardTop}px): ${JSON.stringify(framing.hits)}`);
      assert.ok(framing.minHeight >= 24, `Portrait ${pw}x${ph}: fighters shrank to ${framing.minHeight}px tall`);
    }
    console.log('PASS: Portrait 360x640, 375x667 (3x DPR) and 390x844 frame all 4 fighters above the HUD cards');

    // B1b. HUD names are never cut off. With the longest roster names, every card name fits on desktop,
    //      tablet, landscape and portrait phones, in 2P/3P/4P/teams and Event 8, at 0% and at 999%. On
    //      390x844 the 2P Quick Fight CPU card used to read "CAPTAIN ...", and 4P cut names on tablets.
    {
      const LONGEST = ['atticus-khomeini', 'slush-shovelers', 'mr-beep-blob', 'captain-pigeon'];
      const fitEvidence = [];
      for (const [vw, vh, touch] of [[1280, 720, false], [1024, 768, true], [844, 390, true], [667, 375, true], [390, 844, true], [360, 640, true]]) {
        const s = await openFrame({ viewport: { width: vw, height: vh }, hasTouch: touch, isMobile: touch && Math.min(vw, vh) < 500 });
        const modes = [];
        for (const cell of ['2P', '3P', '4P', 'teams', 'event8']) {
          await s.frame.evaluate(([c, ids]) => {
            const B = window.__BIZARRO_MELEE__;
            B.setPortFighters(ids);
            if (c === '2P') B.startQuickMatch();
            else if (c === 'event8') B.startEvent('ev-final-audit');
            else { B.setTeamBattle(c === 'teams', c === '3P' ? 3 : 4); B.startMode('vs-stock', 'arguefield'); }
          }, [cell, LONGEST]);
          await s.frame.waitForFunction(() => window.__BIZARRO_MELEE__.getMatch()?.status === 'playing', null, { timeout: 10000 });
          for (const pct of [0, 999]) {
            const st = await s.frame.evaluate((p) => {
              const m = window.__BIZARRO_MELEE__.getMatch();
              for (const f of m.fighters) if (!(f.bossMaxHp > 0)) f.percent = p;
              // Two frames: one for the HUD to show the new percent, one for a refit to land.
              return new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(() => {
                const names = [...document.querySelectorAll('#hud-fighters .hud-card-name')];
                // Measure where each card rests. The 0% -> 999% jump starts the hit-shake, which jiggles a
                // card by up to ~17px for a few frames; on a slow runner it is still mid-shake here.
                const cards = [...document.querySelectorAll('#hud-fighters .hud-card')].map((c) => {
                  const shake = c.style.transform;
                  c.style.transform = '';
                  const r = c.getBoundingClientRect();
                  c.style.transform = shake;
                  return r;
                });
                done({
                  cut: names.map((n) => ({ text: n.textContent, px: n.scrollWidth - n.clientWidth })).filter((n) => n.px > 1),
                  offscreen: cards.filter((c) => c.left < -1 || c.right > innerWidth + 1).length,
                  mode: document.getElementById('hud-fighters').className.replace('hud-fighters', '').trim() || 'inline',
                  pct: document.querySelector('#hud-fighters .hud-pct')?.textContent,
                });
              }, 50))));
            }, pct);
            assert.equal(st.cut.length, 0, `${vw}x${vh} ${cell} at ${st.pct}: HUD names cut off ${JSON.stringify(st)}`);
            assert.equal(st.offscreen, 0, `${vw}x${vh} ${cell} at ${st.pct}: HUD card off-screen ${JSON.stringify(st)}`);
            if (pct === 0) modes.push(`${cell}:${st.mode}`);
          }
        }
        // Wide screens keep the full label: desktop 2P shows the P1/CPU tag inline.
        if (vw === 1280) assert.equal(modes[0], '2P:inline', `1280x720 2P should keep the full label inline (${modes.join(' ')})`);
        fitEvidence.push(`${vw}x${vh} ${modes.join(' ')}`);
        await s.ctx.close();
      }
      console.log(`PASS: HUD names fit with the longest roster names at 0% and 999% (${fitEvidence.join('; ')})`);
    }

    // B2. Compact landscape phones 667x375 & 812x375: 4P HUD readability + Event 8 Boss HUD zero overflow & zero touch overlap
    for (const [lw, lh] of [[667, 375], [812, 375]]) {
      const land = await openFrame({ viewport: { width: lw, height: lh }, hasTouch: true, isMobile: true });
      await land.frame.evaluate(() => {
        window.__BIZARRO_MELEE__.setTeamBattle(false, 4);
        window.__BIZARRO_MELEE__.startMode('vs-stock', 'arguefield');
      });
      await land.page.waitForTimeout(800);
      const landCardWidths = await land.frame.evaluate(() =>
        Array.from(document.querySelectorAll('#hud-fighters .hud-card')).map((el) => Math.round(el.getBoundingClientRect().width))
      );
      assert.equal(landCardWidths.length, 4, `Expected 4 HUD cards in 4P landscape ${lw}x${lh}`);
      assert.ok(landCardWidths.every((w) => w >= 100), `Landscape ${lw}x${lh} 4P HUD cards too narrow: ${JSON.stringify(landCardWidths)}`);
      if (lw === 667) await land.page.screenshot({ path: path.join(OUT_DIR, '12-landscape-667.png') });
      await land.frame.evaluate(() => window.__BIZARRO_MELEE__.startEvent('ev-final-audit'));
      await land.page.waitForTimeout(700);
      const landEv8 = await land.frame.evaluate(() => {
        const cards = Array.from(document.querySelectorAll('#hud-fighters .hud-card')).map((c) => {
          const n = c.querySelector('.hud-card-name');
          const r = c.getBoundingClientRect();
          return {
            text: n?.textContent || '',
            right: Math.round(r.right),
            width: Math.round(r.width),
            overflowPx: n ? Math.round(n.scrollWidth - n.clientWidth) : -1,
          };
        });
        const btns = Array.from(document.querySelectorAll('#touch-controls .touch-btn')).map((el) => el.getBoundingClientRect());
        let overlaps = 0;
        for (const c of document.querySelectorAll('#hud-fighters .hud-card')) {
          const cr = c.getBoundingClientRect();
          for (const br of btns) {
            if (br.width <= 0) continue;
            if (Math.min(cr.right, br.right) - Math.max(cr.left, br.left) > 2 &&
                Math.min(cr.bottom, br.bottom) - Math.max(cr.top, br.top) > 2) overlaps++;
          }
        }
        return { cards, overlaps, touchActive: document.body.dataset.touch };
      });
      assert.equal(landEv8.overlaps, 0, `Landscape ${lw}x${lh} Event 8 HUD overlaps touch buttons: ${JSON.stringify(landEv8)}`);
      for (const c of landEv8.cards) {
        assert.ok(c.overflowPx <= 2, `Landscape ${lw}x${lh} Event 8 name overflow: ${JSON.stringify(c)}`);
      }
      await land.ctx.close();
      console.log(`PASS: Landscape ${lw}x${lh} 4P HUD (${landCardWidths.join(', ')}px) + Event 8 0px overflow & 0 touch overlap verified`);
    }
    // B3. Compact landscape 667x375 non-touch (e.g. narrow desktop / controller-only phone): Event 8 Boss HUD 0px name overflow
    {
      const landNoTouch = await openFrame({ viewport: { width: 667, height: 375 }, hasTouch: false, isMobile: false });
      await landNoTouch.frame.evaluate(() => window.__BIZARRO_MELEE__.startEvent('ev-final-audit'));
      await landNoTouch.page.waitForTimeout(700);
      const ev8NoTouch = await landNoTouch.frame.evaluate(() =>
        Array.from(document.querySelectorAll('#hud-fighters .hud-card')).map((c) => {
          const n = c.querySelector('.hud-card-name');
          return { text: n?.textContent || '', width: Math.round(c.getBoundingClientRect().width), overflowPx: n ? Math.round(n.scrollWidth - n.clientWidth) : -1 };
        })
      );
      for (const c of ev8NoTouch) {
        assert.ok(c.overflowPx <= 2, `Landscape 667x375 non-touch Event 8 name overflow: ${JSON.stringify(c)}`);
      }
      await landNoTouch.ctx.close();
      console.log(`PASS: Landscape 667x375 non-touch Event 8 HUD (${ev8NoTouch.map((c) => `${c.text} ${c.width}px`).join(' | ')}) verified`);
    }

    // B4. Touch targets & HUD layout: every touch control and in-match HUD button is >= 44px on touch,
    //     touch buttons never overlap each other, the top row never collides with the timer/pill/Training bar,
    //     and the Training toolbar starts on-screen and pans with a real touch drag. Desktop stays compact.
    {
      const hudGeom = () => {
        const R = (el) => { const b = el.getBoundingClientRect(); return { id: el.id || el.textContent.trim(), l: b.left, t: b.top, r: b.right, b: b.bottom, w: b.width, h: b.height }; };
        const shown = (el) => el && !el.closest('[hidden]') && el.getClientRects().length > 0;
        const hit = (a, b) => Math.min(a.r, b.r) - Math.max(a.l, b.l) > 1 && Math.min(a.b, b.b) - Math.max(a.t, b.t) > 1;
        const touchBtns = [...document.querySelectorAll('#touch-controls .touch-btn')].filter(shown).map(R);
        const hudBtns = [...document.querySelectorAll('.hud-top-right button')].filter(shown).map(R);
        const bar = document.getElementById('hud-training-bar');
        const barCtl = shown(bar) ? [...bar.querySelectorAll('button, select')].map(R) : [];
        const fixed = [R(document.getElementById('hud-timer')), R(document.getElementById('hud-mode-info'))];
        if (shown(bar)) fixed.push(R(bar));
        const issues = [];
        for (let i = 0; i < touchBtns.length; i++) for (let j = i + 1; j < touchBtns.length; j++)
          if (hit(touchBtns[i], touchBtns[j])) issues.push(`touch ${touchBtns[i].id} x ${touchBtns[j].id}`);
        for (const b of hudBtns) for (const f of fixed) if (hit(b, f)) issues.push(`hud ${b.id} x ${f.id || 'pill'}`);
        if (shown(bar) && hit(fixed[0], fixed[2])) issues.push('timer x hud-training-bar');
        if (hudBtns.some((b) => b.r > innerWidth + 0.5 || b.l < -0.5)) issues.push('hud button off-screen');
        return {
          touch: document.body.dataset.touch,
          touchBtns: touchBtns.map((b) => [b.id, Math.round(b.w), Math.round(b.h)]),
          hudBtns: hudBtns.map((b) => [b.id, Math.round(b.w), Math.round(b.h)]),
          barCtl: barCtl.map((b) => [b.id, Math.round(b.l), Math.round(b.h)]),
          barScroll: shown(bar) ? { scrollW: bar.scrollWidth, clientW: bar.clientWidth, rect: R(bar) } : null,
          issues,
        };
      };
      const evidence = [];
      for (const [tw, th] of [[390, 844], [360, 640], [667, 375], [844, 390], [1024, 768]]) {
        const t = await openFrame({ viewport: { width: tw, height: th }, hasTouch: true, isMobile: true });
        await t.frame.evaluate(() => {
          window.__BIZARRO_MELEE__.setTeamBattle(false, 4);
          window.__BIZARRO_MELEE__.startMode('vs-stock', 'arguefield');
        });
        await t.page.waitForTimeout(900);
        const vs = await t.frame.evaluate(hudGeom);
        const tag = `${tw}x${th}`;
        assert.equal(vs.touch, '1', `${tag}: touch controls should be up`);
        assert.equal(vs.touchBtns.length, 7, `${tag}: expected 7 touch buttons`);
        for (const [id, bw, bh] of [...vs.touchBtns, ...vs.hudBtns])
          assert.ok(bw >= 44 && bh >= 44, `${tag}: "${id}" touch target ${bw}x${bh} is under 44px`);
        assert.deepEqual(vs.issues, [], `${tag} VS: HUD/touch overlap ${JSON.stringify(vs.issues)}`);

        await t.frame.evaluate(() => window.__BIZARRO_MELEE__.startMode('training', 'arguefield'));
        await t.page.waitForTimeout(900);
        const tr = await t.frame.evaluate(hudGeom);
        for (const [id, bw, bh] of tr.hudBtns)
          assert.ok(bw >= 44 && bh >= 44, `${tag} Training: "${id}" ${bw}x${bh} under 44px`);
        assert.ok(tr.hudBtns.some(([id]) => id === 'btn-hud-pause'), `${tag} Training: Pause missing`);
        assert.deepEqual(tr.issues, [], `${tag} Training: top-row overlap ${JSON.stringify(tr.issues)}`);
        for (const [id, left, bh] of tr.barCtl) {
          assert.ok(bh >= 44, `${tag} Training bar "${id}" is ${bh}px tall`);
          assert.ok(left >= 0, `${tag} Training bar "${id}" starts off-screen at x=${left}`);
        }
        let panned = 0;
        if (tr.barScroll.scrollW > tr.barScroll.clientW + 1) {
          // Real touch drag across the bar (the iframe fills the host page at 0,0).
          const cdp = await t.ctx.newCDPSession(t.page);
          const y = tr.barScroll.rect.t + tr.barScroll.rect.h / 2;
          const x0 = Math.min(tw - 30, tr.barScroll.rect.r - 20);
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: x0, y }] });
          for (let i = 1; i <= 10; i++) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x0 - i * 20, y }] });
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
          await t.page.waitForTimeout(300);
          panned = await t.frame.evaluate(() => document.getElementById('hud-training-bar').scrollLeft);
          assert.ok(panned > 20, `${tag}: Training bar did not pan on touch drag (scrollLeft ${panned})`);
        }
        if (tw === 390) await t.page.screenshot({ path: path.join(OUT_DIR, '13-touch-training-390.png') });
        // Home-Run / Targets meter sits under the taller touch top row without touching it.
        await t.frame.evaluate(() => window.__BIZARRO_MELEE__.startMode('homerun'));
        await t.page.waitForTimeout(900);
        const hr = await t.frame.evaluate(() => {
          const R = (el) => { const b = el.getBoundingClientRect(); return { l: b.left, t: b.top, r: b.right, b: b.bottom }; };
          const meter = document.getElementById('hud-homerun');
          if (meter.hidden) return { shown: false };
          const m = R(meter);
          const hit = (a, b) => Math.min(a.r, b.r) - Math.max(a.l, b.l) > 1 && Math.min(a.b, b.b) - Math.max(a.t, b.t) > 1;
          const others = ['hud-timer', 'hud-mode-info', 'btn-hud-pause'].map((id) => [id, R(document.getElementById(id))]);
          return { shown: true, touch: document.body.dataset.touch, hits: others.filter(([, r]) => hit(m, r)).map(([id]) => id) };
        });
        assert.ok(hr.shown, `${tag}: Home-Run meter should show`);
        assert.equal(hr.touch, '1', `${tag}: Home-Run should be in touch play`);
        assert.deepEqual(hr.hits, [], `${tag}: Home-Run meter overlaps ${JSON.stringify(hr.hits)}`);
        evidence.push(`${tag} pause ${tr.hudBtns.find(([id]) => id === 'btn-hud-pause').slice(1).join('x')}${panned ? `, bar pans ${Math.round(panned)}px` : ''}`);
        await t.ctx.close();
      }
      // Mouse/keyboard desktop keeps the compact top row and all three Training buttons.
      const d = await openFrame({ viewport: { width: 1280, height: 720 } });
      await d.frame.evaluate(() => window.__BIZARRO_MELEE__.startMode('training', 'arguefield'));
      await d.page.waitForTimeout(700);
      const dg = await d.frame.evaluate(hudGeom);
      assert.equal(dg.touch, '0');
      assert.deepEqual(dg.hudBtns.map(([id]) => id), ['btn-hud-hitboxes', 'btn-hud-reset', 'btn-hud-pause']);
      assert.ok(dg.hudBtns.every(([, , bh]) => bh < 40), `Desktop HUD buttons should stay compact: ${JSON.stringify(dg.hudBtns)}`);
      assert.ok(dg.barCtl.every(([, left]) => left >= 0), `Desktop Training bar clipped: ${JSON.stringify(dg.barCtl)}`);
      assert.deepEqual(dg.issues, [], `Desktop Training overlap ${JSON.stringify(dg.issues)}`);
      await d.ctx.close();
      console.log(`PASS: Touch targets >= 44px, no HUD/touch overlap, Training bar on-screen & pannable, Home-Run meter clear (${evidence.join('; ')}); desktop unchanged`);
    }

    // B5. Landscape-phone Character Select: the fighter grid shows at least two full rows with 2 and 4
    //     players, and every button/select outside the scrolling grid stays on-screen. Before the fix the
    //     wrapped header and port cards left the grid 0-38px tall. Desktop keeps the bio column.
    {
      const cssGeom = () => {
        const grid = document.getElementById('css-grid');
        const tile = grid.firstElementChild.getBoundingClientRect();
        const rowGap = parseFloat(getComputedStyle(grid).rowGap) || 0;
        const offscreen = [...document.querySelectorAll('#screen-css button, #screen-css select')]
          .filter((el) => !grid.contains(el) && !el.closest('[hidden]') && el.getClientRects().length > 0)
          .filter((el) => {
            const r = el.getBoundingClientRect();
            const rules = el.closest('.rules-bar');
            if (rules) { // the rules bar scrolls sideways on phones; only its vertical position matters
              return r.bottom > innerHeight + 0.5 || r.top < -0.5;
            }
            return r.bottom > innerHeight + 0.5 || r.top < -0.5 || r.right > innerWidth + 0.5 || r.left < -0.5;
          })
          .map((el) => el.id || el.textContent.trim().slice(0, 16));
        const rules = document.getElementById('css-rules-bar');
        return {
          rows: +(grid.clientHeight / (tile.height + rowGap)).toFixed(2),
          gridH: grid.clientHeight,
          offscreen,
          rulesScroll: rules.scrollWidth > rules.clientWidth + 1,
          pageScroll: document.getElementById('screen-css').scrollHeight > innerHeight + 1,
          bioShown: getComputedStyle(document.getElementById('css-bio-panel')).display !== 'none',
        };
      };
      const evidence = [];
      for (const [tw, th] of [[667, 375], [740, 360], [844, 390]]) {
        const t = await openFrame({ viewport: { width: tw, height: th }, hasTouch: true, isMobile: true });
        await t.frame.click('#btn-vs-mode');
        await t.page.waitForTimeout(400);
        for (const players of ['2', '4']) {
          await t.frame.selectOption('#sel-player-count', players);
          await t.page.waitForTimeout(300);
          const g = await t.frame.evaluate(cssGeom);
          const tag = `${tw}x${th} ${players}P`;
          assert.ok(g.rows >= 1.8, `${tag} Character Select: fighter grid shows only ${g.rows} rows (${g.gridH}px)`);
          assert.deepEqual(g.offscreen, [], `${tag} Character Select: controls off-screen ${JSON.stringify(g.offscreen)}`);
          assert.equal(g.pageScroll, false, `${tag} Character Select: screen overflows the viewport`);
          assert.equal(g.bioShown, false, `${tag} Character Select: bio column should collapse behind Specials & Bio`);
          evidence.push(`${tag} ${g.rows} rows`);
          if (tw === 667 && players === '4') await t.page.screenshot({ path: path.join(OUT_DIR, '14-css-landscape-667-4p.png') });
        }
        // The rules bar scrolls sideways; its last control can be scrolled into view.
        const lastRule = await t.frame.evaluate(() => {
          const bar = document.getElementById('css-rules-bar');
          bar.scrollLeft = bar.scrollWidth;
          const b = bar.lastElementChild.getBoundingClientRect();
          return { r: b.right, l: b.left };
        });
        assert.ok(lastRule.r <= tw + 0.5 && lastRule.l >= 0, `${tw}x${th}: last rules control unreachable ${JSON.stringify(lastRule)}`);
        // Specials & Bio still opens as an overlay.
        await t.frame.click('#btn-css-bio-toggle');
        await t.page.waitForTimeout(200);
        assert.ok(await t.frame.evaluate(() => getComputedStyle(document.getElementById('css-bio-panel')).display !== 'none'),
          `${tw}x${th}: Specials & Bio overlay did not open`);
        await t.ctx.close();
      }
      // Desktop keeps the wide layout: one-line header, 7-column grid, bio column visible.
      const d = await openFrame({ viewport: { width: 1280, height: 720 } });
      await d.frame.click('#btn-vs-mode');
      await d.page.waitForTimeout(400);
      const dg = await d.frame.evaluate(() => ({
        cols: getComputedStyle(document.getElementById('css-grid')).gridTemplateColumns.split(' ').length,
        bio: getComputedStyle(document.getElementById('css-bio-panel')).display !== 'none',
        tileCanvas: Math.round(document.querySelector('#css-grid canvas').getBoundingClientRect().height),
      }));
      assert.deepEqual(dg, { cols: 7, bio: true, tileCanvas: 66 }, `Desktop Character Select changed: ${JSON.stringify(dg)}`);
      await d.ctx.close();
      console.log(`PASS: Landscape-phone Character Select shows >= 1.8 fighter rows with all controls on-screen (${evidence.join('; ')}); desktop unchanged`);
    }

    // B6. Wave-4 HUD, responsive & keyboard/a11y regressions:
    //     1) Portrait phones (360x640, 375x667, 390x844) & narrow desktop/iframe (768x520) in 4P Teams CSS
    //        keep >= 2.5 fighter rows visible, all controls & pick banner on-screen, non-overlapping Bio overlay
    //        dismissible via Escape, plus no horizontal overflow in Controller modal or 4P VS Splash.
    //     2) Player badges (.tile-badge, .port-tag) pass WCAG AA contrast (>= 4.5:1) across all 4 player colors.
    //     3) Pause modal locks background HUD with inert/aria-hidden so Tab never leaks behind it, modals trap Tab
    //        and restore focus on Escape (including Controller key-rebind cancel), and ARIA dialog/control semantics pass.
    {
      const wave4Evidence = [];
      for (const [tw, th, touch] of [[360, 640, true], [375, 667, true], [390, 844, true], [768, 520, false]]) {
        const t = await openFrame({ viewport: { width: tw, height: th }, hasTouch: touch, isMobile: touch });
        await t.frame.click('#btn-vs-mode');
        await t.page.waitForTimeout(250);
        await t.frame.evaluate(() => window.__BIZARRO_MELEE__.setTeamBattle(true, 4));
        await t.page.waitForTimeout(250);
        const g = await t.frame.evaluate(() => {
          const grid = document.getElementById('css-grid');
          const tile = grid.firstElementChild.getBoundingClientRect();
          const rowGap = parseFloat(getComputedStyle(grid).rowGap) || 0;
          const banner = document.querySelector('.css-pick-banner').getBoundingClientRect();
          const offscreen = [...document.querySelectorAll('#screen-css button, #screen-css select')]
            .filter((el) => !grid.contains(el) && !el.closest('[hidden]') && el.getClientRects().length > 0)
            .filter((el) => {
              const r = el.getBoundingClientRect();
              if (el.closest('.rules-bar')) return r.bottom > innerHeight + 0.5 || r.top < -0.5;
              return r.bottom > innerHeight + 0.5 || r.top < -0.5 || r.right > innerWidth + 0.5 || r.left < -0.5;
            })
            .map((el) => el.id || el.textContent.trim().slice(0, 16));
          return {
            rows: +(grid.clientHeight / (tile.height + rowGap)).toFixed(2),
            gridH: grid.clientHeight,
            bannerRight: Math.round(banner.right),
            offscreen,
            pageScroll: document.getElementById('screen-css').scrollHeight > innerHeight + 1,
          };
        });
        assert.ok(g.rows >= 2.5, `${tw}x${th} 4P Teams CSS: fighter grid shows only ${g.rows} rows (${g.gridH}px)`);
        assert.ok(g.bannerRight <= tw + 1, `${tw}x${th} 4P Teams CSS: pick banner overflows right (${g.bannerRight} > ${tw})`);
        assert.deepEqual(g.offscreen, [], `${tw}x${th} 4P Teams CSS: controls off-screen ${JSON.stringify(g.offscreen)}`);
        assert.equal(g.pageScroll, false, `${tw}x${th} 4P Teams CSS: screen overflows viewport vertically`);

        // Specials & Bio overlay clears the pick banner and closes cleanly on Escape without leaving CSS.
        await t.frame.click('#btn-css-bio-toggle');
        await t.page.waitForTimeout(150);
        const bioOpen = await t.frame.evaluate(() => {
          const panel = document.getElementById('css-bio-panel').getBoundingClientRect();
          const banner = document.querySelector('.css-pick-banner').getBoundingClientRect();
          const toggle = document.getElementById('btn-css-bio-toggle');
          return {
            h: Math.round(panel.height),
            overlapsBanner: panel.top < banner.bottom - 1,
            expanded: toggle.getAttribute('aria-expanded'),
          };
        });
        assert.ok(bioOpen.h >= 180, `${tw}x${th} Specials & Bio overlay too short (${bioOpen.h}px)`);
        assert.equal(bioOpen.overlapsBanner, false, `${tw}x${th} Specials & Bio overlay overlaps pick banner`);
        assert.equal(bioOpen.expanded, 'true', `${tw}x${th} Bio toggle missing aria-expanded="true"`);
        await t.page.keyboard.press('Escape');
        await t.frame.waitForFunction(() => !document.getElementById('css-bio-panel')?.classList.contains('bio-open'), { timeout: 3000 });
        const bioClosed = await t.frame.evaluate(() => ({
          screen: window.__BIZARRO_MELEE__.getState().screen,
          expanded: document.getElementById('btn-css-bio-toggle')?.getAttribute('aria-expanded'),
          activeId: document.activeElement?.id || '',
        }));
        assert.equal(bioClosed.screen, 'css', `${tw}x${th} Escape on open Bio overlay must stay on CSS`);
        assert.equal(bioClosed.expanded, 'false', `${tw}x${th} Escape must reset aria-expanded="false"`);
        assert.equal(bioClosed.activeId, 'btn-css-bio-toggle', `${tw}x${th} Escape must return focus to Bio toggle`);

        if (touch && tw <= 390) {
          // Controller modal has zero horizontal overflow on narrow portrait phones
          await t.frame.evaluate(() => window.__BIZARRO_MELEE__.openScreen('controller'));
          await t.page.waitForTimeout(180);
          const ctrlOverflow = await t.frame.evaluate(() => {
            const card = document.querySelector('#screen-controller .modal-card');
            const cr = card.getBoundingClientRect();
            const sel = document.getElementById('sel-pad-profile').getBoundingClientRect();
            return { overflowPx: card.scrollWidth - card.clientWidth, selRightDiff: Math.round(sel.right - cr.right) };
          });
          assert.ok(ctrlOverflow.overflowPx <= 1, `${tw}x${th} Controller modal overflows horizontally by ${ctrlOverflow.overflowPx}px`);
          assert.ok(ctrlOverflow.selRightDiff <= 1, `${tw}x${th} Controller Layout select overflows modal right by ${ctrlOverflow.selRightDiff}px`);

          // 4P VS Splash fits horizontally inside narrow portrait viewports
          await t.frame.evaluate(() => {
            window.__BIZARRO_MELEE__.setTeamBattle(false, 4);
            window.__BIZARRO_MELEE__.startMode('vs-stock', 'arguefield');
            const m = window.__BIZARRO_MELEE__.getMatch();
            if (m) { m.status = 'intro'; m.introTimer = 90; }
          });
          await t.frame.waitForFunction(() => !document.getElementById('hud-vs-splash')?.hidden, { timeout: 3000 });
          const vsBox = await t.frame.evaluate(() => {
            const el = document.getElementById('hud-vs-splash');
            const r = el.getBoundingClientRect();
            return { hidden: el.hidden, width: Math.round(r.width), left: Math.round(r.left), right: Math.round(r.right), vw: window.innerWidth };
          });
          assert.ok(!vsBox.hidden && vsBox.width > 100 && vsBox.left >= 0 && vsBox.right <= tw + 1,
            `${tw}x${th} 4P VS Splash missing or overflows viewport: ${JSON.stringify(vsBox)}`);
        }
        wave4Evidence.push(`${tw}x${th} ${g.rows} rows`);
        await t.ctx.close();
      }

      // Contrast + Modal Focus Containment + ARIA Semantics verification
      const a11y = await openFrame({ viewport: { width: 1280, height: 720 } });
      await a11y.frame.click('#btn-vs-mode');
      await a11y.page.waitForTimeout(200);
      await a11y.frame.evaluate(() => window.__BIZARRO_MELEE__.setTeamBattle(true, 4));
      await a11y.page.waitForTimeout(200);

      const badgeContrasts = await a11y.frame.evaluate(() => {
        const parse = (s) => {
          const m = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i.exec(s || '');
          return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0];
        };
        const lum = ([r, g, b]) => {
          const f = (v) => { const x = v / 255; return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4); };
          return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
        };
        const ratio = (c1, c2) => {
          const l1 = lum(c1), l2 = lum(c2);
          return +((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)).toFixed(2);
        };
        return [...document.querySelectorAll('#screen-css .tile-badge, #screen-css .port-tag')].map((el) => {
          const cs = getComputedStyle(el);
          return { cls: el.className, text: el.textContent.trim(), ratio: ratio(parse(cs.color), parse(cs.backgroundColor)) };
        });
      });
      assert.ok(badgeContrasts.length >= 8, `Expected >= 8 4P player badges, got ${badgeContrasts.length}`);
      for (const b of badgeContrasts) {
        assert.ok(b.ratio >= 4.5, `Low contrast on ${b.cls} "${b.text}": ${b.ratio}:1 < 4.5:1`);
      }

      const ariaCheck = await a11y.frame.evaluate(() => {
        const errs = [];
        if (document.getElementById('css-grid')?.getAttribute('role') === 'grid') errs.push('#css-grid still uses invalid role="grid"');
        for (const m of document.querySelectorAll('.screen-modal')) {
          if (m.getAttribute('role') !== 'dialog' || m.getAttribute('aria-modal') !== 'true') errs.push(`#${m.id} missing dialog/aria-modal`);
          const lblId = m.getAttribute('aria-labelledby');
          if (!lblId || !document.getElementById(lblId)) errs.push(`#${m.id} missing valid aria-labelledby`);
        }
        for (const s of document.querySelectorAll('#css-ports select')) {
          if (!s.getAttribute('aria-label')) errs.push('CPU level <select> missing aria-label');
        }
        if (!document.getElementById('btn-active-port-0')?.hasAttribute('aria-pressed')) errs.push('port-tab missing aria-pressed');
        return errs;
      });
      assert.deepEqual(ariaCheck, [], `ARIA semantic check failed: ${JSON.stringify(ariaCheck)}`);

      // Pause modal opened via Escape in Training Lab traps Tab inside #screen-pause and sets #screen-hud inert
      await a11y.frame.evaluate(() => {
        window.__BIZARRO_MELEE__.startMode('training', 'arguefield');
        const m = window.__BIZARRO_MELEE__.getMatch();
        m.status = 'playing'; m.introTimer = 0;
      });
      await a11y.page.waitForTimeout(200);
      await a11y.page.keyboard.press('Escape');
      await a11y.frame.waitForFunction(() => window.__BIZARRO_MELEE__.getState().screen === 'pause', { timeout: 3000 });
      const pauseInit = await a11y.frame.evaluate(() => ({
        hudInert: Boolean(document.getElementById('screen-hud')?.inert),
        hudAriaHidden: document.getElementById('screen-hud')?.getAttribute('aria-hidden'),
        activeId: document.activeElement?.id || '',
        inPause: Boolean(document.getElementById('screen-pause')?.contains(document.activeElement)),
      }));
      assert.equal(pauseInit.hudInert, true, 'Background HUD must be inert while Pause modal is open');
      assert.equal(pauseInit.hudAriaHidden, 'true', 'Background HUD must be aria-hidden while Pause modal is open');
      assert.equal(pauseInit.inPause, true, `Focus must move into Pause modal on Escape, got "${pauseInit.activeId}"`);

      for (let i = 0; i < 18; i++) {
        await a11y.page.keyboard.press('Tab');
        await a11y.page.waitForTimeout(25);
        const inside = await a11y.frame.evaluate(() => ({
          id: document.activeElement?.id || document.activeElement?.tagName,
          inPause: Boolean(document.getElementById('screen-pause')?.contains(document.activeElement)),
        }));
        assert.equal(inside.inPause, true, `Tab #${i + 1} escaped Pause modal to "${inside.id}"`);
      }
      await a11y.page.keyboard.press('Shift+Tab');
      await a11y.page.waitForTimeout(30);
      assert.equal(
        await a11y.frame.evaluate(() => Boolean(document.getElementById('screen-pause')?.contains(document.activeElement))),
        true,
        'Shift+Tab must remain trapped inside Pause modal'
      );

      // Resuming clears inert/aria-hidden on HUD
      await a11y.page.keyboard.press('Escape');
      await a11y.frame.waitForFunction(() => window.__BIZARRO_MELEE__.getState().screen === 'match', { timeout: 3000 });
      const resumedHud = await a11y.frame.evaluate(() => ({
        hudInert: Boolean(document.getElementById('screen-hud')?.inert),
        hudAriaHidden: document.getElementById('screen-hud')?.getAttribute('aria-hidden'),
      }));
      assert.equal(resumedHud.hudInert, false, 'Resuming match must clear inert on HUD');
      assert.equal(resumedHud.hudAriaHidden, null, 'Resuming match must clear aria-hidden on HUD');

      // Title -> Settings via keyboard Enter moves focus into Settings; Escape returns focus to #btn-settings-open
      await a11y.frame.locator('#btn-hud-pause').click();
      await a11y.page.waitForTimeout(120);
      await a11y.frame.locator('#btn-pause-title').click();
      await a11y.frame.waitForFunction(() => window.__BIZARRO_MELEE__.getState().screen === 'title', { timeout: 3000 });
      await a11y.frame.locator('#btn-settings-open').focus();
      await a11y.page.keyboard.press('Enter');
      await a11y.frame.waitForFunction(() => window.__BIZARRO_MELEE__.getState().screen === 'settings', { timeout: 3000 });
      const inSettings = await a11y.frame.evaluate(() => Boolean(document.getElementById('screen-settings')?.contains(document.activeElement)));
      assert.equal(inSettings, true, 'Opening Settings via keyboard must move focus into Settings dialog');
      await a11y.page.keyboard.press('Escape');
      await a11y.frame.waitForFunction(() => window.__BIZARRO_MELEE__.getState().screen === 'title', { timeout: 3000 });
      const backTrigger = await a11y.frame.evaluate(() => document.activeElement?.id || '');
      assert.equal(backTrigger, 'btn-settings-open', `Closing Settings via Escape must restore focus to btn-settings-open, got "${backTrigger}"`);

      // Controller key-rebind Escape preserves focus on the rebind button instead of dropping to BODY
      await a11y.frame.locator('#btn-controller-open').click();
      await a11y.frame.waitForFunction(() => window.__BIZARRO_MELEE__.getState().screen === 'controller', { timeout: 3000 });
      await a11y.frame.locator('#ctrl-rebind-list .rebind-btn').first().click();
      await a11y.page.waitForTimeout(60);
      await a11y.page.keyboard.press('Escape');
      await a11y.page.waitForTimeout(100);
      const afterRebindCancel = await a11y.frame.evaluate(() => ({
        screen: window.__BIZARRO_MELEE__.getState().screen,
        act: document.activeElement?.dataset?.rebindAction || '',
      }));
      assert.equal(afterRebindCancel.screen, 'controller', 'Cancelling rebind with Escape must stay on Controller screen');
      assert.equal(afterRebindCancel.act, 'attack', `Cancelling rebind must preserve focus on Attack button, got "${afterRebindCancel.act}"`);
      await a11y.ctx.close();

      console.log(`PASS: Wave-4 responsive CSS/VS-Splash/Controller (${wave4Evidence.join('; ')}), 4P badge contrast >= 4.5:1 (min ${Math.min(...badgeContrasts.map((b) => b.ratio))}:1), modal focus trap/restore & ARIA semantics verified`);
    }

    // B7. Wave-5 responsive, forced-colors, focus containment & ARIA regressions:
    //     1) 320x568 touch portrait: Stage/Controller modals have 0 horizontal overflow, touch stick & >=44px
    //        buttons have 0 overlap, and 4P Results stat cards are never crushed (<100px).
    //     2) 400% zoom (320x256): 4P Teams CSS scrolls cleanly with visible fighter grid (>=120px).
    //     3) 200% text scaling (1280x720 @ 32px root): Title footer wraps inside card (0 clipping) and
    //        Results stat cards stay readable (>=100px).
    //     4) Forced-colors (Windows High Contrast): menus/HUD cards stay opaque over 3D canvas, title text
    //        is visible, active port tabs are distinct, and bio stat bars remain visible.
    //     5) Narrow CSS Bio overlay locks occluded #css-grid-wrap with inert/aria-hidden, focuses Close,
    //        blocks Tab/Arrow leak, restores focus on Close/Escape, and auto-closes on desktop resize.
    //     6) Training Lab HUD buttons (#btn-hud-hitboxes, #btn-hud-reset) return focus to arena so Space
    //        jumps instead of re-toggling hitboxes; Title->CSS->Back restores focus; Pause 3D toggle,
    //        rebind buttons/live region, volume sliders, online status & decorative canvases expose ARIA.
    {
      // 1) 320x568 touch portrait
      const p320 = await openFrame({ viewport: { width: 320, height: 568 }, hasTouch: true, isMobile: true });
      await p320.frame.evaluate(() => window.__BIZARRO_MELEE__.openScreen('stage'));
      await p320.page.waitForTimeout(100);
      const st320 = await p320.frame.evaluate(() => {
        const card = document.querySelector('#screen-stage .modal-card');
        const btn = document.getElementById('btn-stage-random').getBoundingClientRect();
        return { overflowPx: card.scrollWidth - card.clientWidth, btnRight: Math.round(btn.right) };
      });
      assert.ok(st320.overflowPx <= 1 && st320.btnRight <= 320, `320x568 Stage modal overflows: ${JSON.stringify(st320)}`);

      await p320.frame.evaluate(() => window.__BIZARRO_MELEE__.openScreen('controller'));
      await p320.page.waitForTimeout(100);
      const ctrl320 = await p320.frame.evaluate(() => {
        const card = document.querySelector('#screen-controller .modal-card');
        const btn = document.getElementById('btn-controller-reset').getBoundingClientRect();
        const clips = [...document.querySelectorAll('.rebind-btn')].filter((b) => b.scrollWidth > b.clientWidth + 1).length;
        return { overflowPx: card.scrollWidth - card.clientWidth, btnRight: Math.round(btn.right), clips };
      });
      assert.ok(ctrl320.overflowPx <= 1 && ctrl320.btnRight <= 320 && ctrl320.clips === 0,
        `320x568 Controller modal overflows or clips rebinds: ${JSON.stringify(ctrl320)}`);

      await p320.frame.evaluate(() => {
        window.__BIZARRO_MELEE__.setTeamBattle(false, 4);
        window.__BIZARRO_MELEE__.startMode('vs-stock', 'final-obligation');
        const m = window.__BIZARRO_MELEE__.getMatch();
        if (m) { m.status = 'playing'; m.introTimer = 0; }
      });
      await p320.page.waitForTimeout(180);
      const touch320 = await p320.frame.evaluate(() => {
        const stick = document.getElementById('touch-stick-zone').getBoundingClientRect();
        const btns = [...document.querySelectorAll('.touch-btn')].map((b) => {
          const r = b.getBoundingClientRect();
          return { lbl: b.textContent.trim(), l: r.left, r: r.right, t: r.top, b: r.bottom, w: r.width, h: r.height };
        });
        const stickOverlaps = btns.filter((b) => b.l < stick.right && b.r > stick.left && b.t < stick.bottom && b.b > stick.top).map((b) => b.lbl);
        const btnOverlaps = [];
        for (let i = 0; i < btns.length; i++) {
          for (let j = i + 1; j < btns.length; j++) {
            const a = btns[i], b = btns[j];
            if (a.l < b.r && a.r > b.l && a.t < b.b && a.b > b.t) btnOverlaps.push(`${a.lbl}/${b.lbl}`);
          }
        }
        return {
          gap: Math.round(Math.min(...btns.map((b) => b.l)) - stick.right),
          minSize: Math.round(Math.min(...btns.map((b) => Math.min(b.w, b.h)))),
          stickOverlaps,
          btnOverlaps,
        };
      });
      assert.deepEqual(touch320.stickOverlaps, [], `320x568 touch stick overlaps buttons: ${JSON.stringify(touch320)}`);
      assert.deepEqual(touch320.btnOverlaps, [], `320x568 touch buttons overlap each other: ${JSON.stringify(touch320)}`);
      assert.ok(touch320.minSize >= 44 && touch320.gap >= 8, `320x568 touch targets/gap invalid: ${JSON.stringify(touch320)}`);

      await p320.frame.evaluate(() => {
        const m = window.__BIZARRO_MELEE__.getMatch();
        m.status = 'ended'; m.winnerPort = 0; m.endTimer = 1;
      });
      await p320.frame.waitForFunction(() => window.__BIZARRO_MELEE__.getState().screen === 'results', { timeout: 3000 });
      const res320 = await p320.frame.evaluate(() => ({
        cardsH: Math.round(document.getElementById('results-cards').getBoundingClientRect().height),
        actionsBottom: Math.round(document.querySelector('.results-actions').getBoundingClientRect().bottom),
      }));
      assert.ok(res320.cardsH >= 100 && res320.actionsBottom <= 568, `320x568 4P Results crushed/clipped: ${JSON.stringify(res320)}`);
      await p320.ctx.close();

      // 2) 400% zoom (320x256) 4P Teams CSS
      const z400 = await openFrame({ viewport: { width: 320, height: 256 } });
      await z400.frame.click('#btn-vs-mode');
      await z400.page.waitForTimeout(150);
      await z400.frame.evaluate(() => window.__BIZARRO_MELEE__.setTeamBattle(true, 4));
      await z400.page.waitForTimeout(150);
      const css400 = await z400.frame.evaluate(() => ({
        gridH: Math.round(document.getElementById('css-grid').getBoundingClientRect().height),
        overflowY: getComputedStyle(document.getElementById('screen-css')).overflowY,
      }));
      assert.ok(css400.gridH >= 120 && css400.overflowY === 'auto', `320x256 (400% zoom) CSS grid collapsed: ${JSON.stringify(css400)}`);
      await z400.ctx.close();

      // 3) 200% text scaling (1280x720 @ 32px root) Title + Results
      const t200 = await openFrame({ viewport: { width: 1280, height: 720 } });
      await t200.frame.addStyleTag({ content: 'html { font-size: 32px !important; }' });
      await t200.page.waitForTimeout(100);
      const title200 = await t200.frame.evaluate(() => {
        const card = document.querySelector('.title-card');
        const cr = card.getBoundingClientRect();
        const clipped = [...document.querySelectorAll('.title-footer-actions button')].filter((b) => {
          const r = b.getBoundingClientRect();
          return r.left < cr.left - 1 || r.right > cr.right + 1;
        }).length;
        return { overflowPx: card.scrollWidth - card.clientWidth, clipped };
      });
      assert.ok(title200.overflowPx <= 1 && title200.clipped === 0, `200% text scaling Title overflows: ${JSON.stringify(title200)}`);
      await t200.frame.evaluate(() => {
        window.__BIZARRO_MELEE__.startMode('vs-stock', 'final-obligation');
        const m = window.__BIZARRO_MELEE__.getMatch();
        m.status = 'ended'; m.winnerPort = 0; m.endTimer = 1;
      });
      await t200.frame.waitForFunction(() => window.__BIZARRO_MELEE__.getState().screen === 'results', { timeout: 3000 });
      const res200H = await t200.frame.evaluate(() => Math.round(document.getElementById('results-cards').getBoundingClientRect().height));
      assert.ok(res200H >= 100, `200% text scaling Results stat cards crushed (${res200H}px)`);
      await t200.ctx.close();

      // 4) Forced-colors / Windows High Contrast
      const fc = await openFrame({ viewport: { width: 1280, height: 720 }, forcedColors: 'active' });
      const fcTitle = await fc.frame.evaluate(() => ({
        cardBg: getComputedStyle(document.querySelector('.title-card')).backgroundColor,
        titleColor: getComputedStyle(document.querySelector('.title-main')).color,
      }));
      assert.notEqual(fcTitle.cardBg, 'rgba(0, 0, 0, 0)', `Forced-colors Title card must be opaque (${JSON.stringify(fcTitle)})`);
      assert.notEqual(fcTitle.titleColor, 'rgba(0, 0, 0, 0)', `Forced-colors Title main text must be visible (${JSON.stringify(fcTitle)})`);
      await fc.frame.click('#btn-vs-mode');
      await fc.page.waitForTimeout(120);
      const fcCss = await fc.frame.evaluate(() => ({
        screenBg: getComputedStyle(document.getElementById('screen-css')).backgroundColor,
        activeTabBg: getComputedStyle(document.querySelector('.port-tab.active')).backgroundColor,
        inactiveTabBg: getComputedStyle(document.querySelector('.port-tab:not(.active)')).backgroundColor,
        statFillBg: getComputedStyle(document.querySelector('.stat-bar > i')).backgroundColor,
      }));
      assert.notEqual(fcCss.screenBg, 'rgba(0, 0, 0, 0)', `Forced-colors CSS screen must be opaque (${JSON.stringify(fcCss)})`);
      assert.notEqual(fcCss.activeTabBg, fcCss.inactiveTabBg, `Forced-colors active port tab must be distinct (${JSON.stringify(fcCss)})`);
      assert.notEqual(fcCss.statFillBg, 'rgba(0, 0, 0, 0)', `Forced-colors stat bar fill must be visible (${JSON.stringify(fcCss)})`);
      await fc.frame.evaluate(() => {
        window.__BIZARRO_MELEE__.startMode('vs-stock', 'final-obligation');
        const m = window.__BIZARRO_MELEE__.getMatch();
        if (m) { m.status = 'playing'; m.introTimer = 0; }
      });
      await fc.page.waitForTimeout(120);
      const fcHudBg = await fc.frame.evaluate(() => getComputedStyle(document.querySelector('.hud-card')).backgroundColor);
      assert.notEqual(fcHudBg, 'rgba(0, 0, 0, 0)', `Forced-colors HUD card must be opaque (${fcHudBg})`);
      await fc.ctx.close();

      // 5 & 6) Narrow CSS Bio overlay inert/focus/resize, Title->CSS->Back focus restore, Training HUD focus release & ARIA
      const w5 = await openFrame({ viewport: { width: 390, height: 844 } });
      await w5.frame.locator('#btn-vs-mode').focus();
      await w5.page.keyboard.press('Enter');
      await w5.frame.waitForFunction(() => window.__BIZARRO_MELEE__.getState().screen === 'css', { timeout: 3000 });
      await w5.frame.click('#btn-css-back');
      await w5.frame.waitForFunction(() => window.__BIZARRO_MELEE__.getState().screen === 'title', { timeout: 3000 });
      assert.equal(await w5.frame.evaluate(() => document.activeElement?.id), 'btn-vs-mode',
        'Title -> CSS -> Back must restore focus to #btn-vs-mode');

      await w5.frame.click('#btn-vs-mode');
      await w5.page.waitForTimeout(120);
      await w5.frame.click('#btn-css-bio-toggle');
      await w5.page.waitForTimeout(100);
      const bioOpenState = await w5.frame.evaluate(() => ({
        gridInert: Boolean(document.getElementById('css-grid-wrap')?.inert),
        gridAriaHidden: document.getElementById('css-grid-wrap')?.getAttribute('aria-hidden'),
        activeId: document.activeElement?.id || '',
      }));
      assert.equal(bioOpenState.gridInert, true, 'Bio overlay must set #css-grid-wrap inert');
      assert.equal(bioOpenState.gridAriaHidden, 'true', 'Bio overlay must set #css-grid-wrap aria-hidden="true"');
      assert.equal(bioOpenState.activeId, 'btn-css-bio-close', 'Opening Bio overlay must focus Close button');
      for (let i = 0; i < 8; i++) {
        await w5.page.keyboard.press('Tab');
        await w5.page.waitForTimeout(20);
        assert.equal(await w5.frame.evaluate(() => document.getElementById('css-grid-wrap').contains(document.activeElement)), false,
          `Tab #${i + 1} leaked into occluded #css-grid-wrap behind Bio overlay`);
      }
      await w5.page.keyboard.press('ArrowDown');
      await w5.page.waitForTimeout(60);
      assert.equal(await w5.frame.evaluate(() => document.getElementById('css-grid-wrap').contains(document.activeElement)), false,
        'ArrowDown leaked into occluded #css-grid-wrap behind Bio overlay');
      await w5.frame.click('#btn-css-bio-close');
      await w5.page.waitForTimeout(80);
      assert.equal(await w5.frame.evaluate(() => Boolean(document.getElementById('css-grid-wrap')?.inert)), false,
        'Closing Bio overlay must clear #css-grid-wrap inert');
      assert.equal(await w5.frame.evaluate(() => document.activeElement?.id), 'btn-css-bio-toggle',
        'Closing Bio overlay must restore focus to toggle button');

      // Clicking non-focusable text inside open Bio overlay then pressing Enter must close Bio, NOT exit CSS to Title
      await w5.frame.click('#btn-css-bio-toggle');
      await w5.page.waitForTimeout(80);
      await w5.frame.click('#bio-desc');
      await w5.page.waitForTimeout(40);
      await w5.page.keyboard.press('Enter');
      await w5.page.waitForTimeout(100);
      assert.equal(await w5.frame.evaluate(() => window.__BIZARRO_MELEE__.getState().screen), 'css',
        'Pressing Enter after clicking text inside Bio overlay must stay on CSS');
      assert.equal(await w5.frame.evaluate(() => document.getElementById('css-bio-panel')?.classList.contains('bio-open')), false,
        'Pressing Enter after clicking text inside Bio overlay must close Bio overlay');

      // Re-open Bio overlay and resize to desktop -> must auto-close and clear inert
      await w5.frame.click('#btn-css-bio-toggle');
      await w5.page.waitForTimeout(80);
      await w5.page.setViewportSize({ width: 1280, height: 720 });
      await w5.page.waitForTimeout(150);
      assert.equal(await w5.frame.evaluate(() => Boolean(document.getElementById('css-grid-wrap')?.inert)), false,
        'Resizing to desktop must close Bio overlay and clear #css-grid-wrap inert');

      // Training Lab HUD buttons return focus to arena so Space does not re-toggle Hitboxes
      await w5.frame.evaluate(() => {
        window.__BIZARRO_MELEE__.startMode('training', 'arguefield');
        const m = window.__BIZARRO_MELEE__.getMatch();
        if (m) { m.status = 'playing'; m.introTimer = 0; }
      });
      await w5.page.waitForTimeout(150);
      await w5.frame.click('#btn-hud-hitboxes');
      await w5.page.waitForTimeout(60);
      const hbAfterClick = await w5.frame.locator('#btn-hud-hitboxes').textContent();
      assert.equal(await w5.frame.evaluate(() => document.activeElement?.tagName), 'BODY',
        'Clicking #btn-hud-hitboxes must return focus to arena');
      await w5.page.keyboard.press('Space');
      await w5.page.waitForTimeout(60);
      assert.equal(await w5.frame.locator('#btn-hud-hitboxes').textContent(), hbAfterClick,
        'Space jump after clicking #btn-hud-hitboxes must not re-toggle hitboxes');
      await w5.frame.click('#btn-hud-reset');
      await w5.page.waitForTimeout(60);
      assert.equal(await w5.frame.evaluate(() => document.activeElement?.tagName), 'BODY',
        'Clicking #btn-hud-reset must return focus to arena');

      // ARIA semantics: Pause 3D toggle, rebind aria-pressed + live status, volume aria-valuetext, online status, decorative canvases
      await w5.frame.click('#btn-hud-pause');
      await w5.page.waitForTimeout(80);
      const hasWebGl = await w5.frame.evaluate(() => window.__BIZARRO_MELEE__.getState().gfx === '3d');
      const p3dBefore = await w5.frame.locator('#btn-pause-3d').getAttribute('aria-pressed');
      await w5.frame.click('#btn-pause-3d');
      const p3dAfter = await w5.frame.locator('#btn-pause-3d').getAttribute('aria-pressed');
      if (hasWebGl) {
        assert.ok((p3dBefore === 'true' && p3dAfter === 'false') || (p3dBefore === 'false' && p3dAfter === 'true'),
          `#btn-pause-3d aria-pressed must toggle when 3D WebGL is available (${p3dBefore} -> ${p3dAfter})`);
      } else {
        assert.equal(p3dBefore, 'false', '#btn-pause-3d must report aria-pressed="false" in 2D-only fallback');
        assert.equal(p3dAfter, 'false', '#btn-pause-3d must remain aria-pressed="false" in 2D-only fallback');
      }

      await w5.frame.click('#btn-pause-controller');
      await w5.page.waitForTimeout(80);
      await w5.frame.click('.rebind-btn[data-rebind-action="attack"]');
      await w5.page.waitForTimeout(60);
      assert.equal(await w5.frame.locator('.rebind-btn[data-rebind-action="attack"]').getAttribute('aria-pressed'), 'true',
        'Listening rebind button must expose aria-pressed="true"');
      assert.ok((await w5.frame.locator('#ctrl-rebind-status').textContent()).includes('Listening for Attack'),
        'Rebind live region must announce listening state');
      await w5.page.keyboard.press('Escape');
      await w5.page.waitForTimeout(60);
      assert.equal(await w5.frame.locator('.rebind-btn[data-rebind-action="attack"]').getAttribute('aria-pressed'), 'false',
        'Cancelled rebind button must reset aria-pressed="false"');

      const w5Aria = await w5.frame.evaluate(() => ({
        sfxVt: document.getElementById('inp-sfx-vol')?.getAttribute('aria-valuetext'),
        sfxLbl: document.getElementById('lbl-sfx-vol')?.textContent,
        musicVt: document.getElementById('inp-music-vol')?.getAttribute('aria-valuetext'),
        onlineRole: document.getElementById('online-status')?.getAttribute('role'),
        onlineLive: document.getElementById('online-status')?.getAttribute('aria-live'),
        bioHidden: document.getElementById('bio-portrait')?.getAttribute('aria-hidden'),
        tileHidden: document.querySelector('#css-grid canvas')?.getAttribute('aria-hidden'),
      }));
      assert.ok(w5Aria.sfxVt?.endsWith('%') && w5Aria.sfxLbl === w5Aria.sfxVt && w5Aria.musicVt?.endsWith('%'),
        `Volume sliders missing percentage aria-valuetext/readout: ${JSON.stringify(w5Aria)}`);
      assert.equal(w5Aria.onlineRole, 'status', '#online-status missing role="status"');
      assert.equal(w5Aria.onlineLive, 'polite', '#online-status missing aria-live="polite"');
      assert.equal(w5Aria.bioHidden, 'true', '#bio-portrait missing aria-hidden="true"');
      assert.equal(w5Aria.tileHidden, 'true', 'CSS tile portrait canvas missing aria-hidden="true"');
      await w5.ctx.close();

      console.log(`PASS: Wave-5 QA verified (320px portrait touch gap=${touch320.gap}px & Results ${res320.cardsH}px; 400% zoom CSS ${css400.gridH}px; 200% text Title 0px overflow & Results ${res200H}px; forced-colors opaque/distinct; Bio overlay inert/focus; Training HUD focus release; CSS->Title focus restore & ARIA)`);
    }

    // B8. Wave-6 Design/HUD/A11y regressions:
    //     1) 200% text scaling (1280x720 @ 32px root): Training bar & tech feed clear HUD top row,
    //        Home-Run banner clears HUD top row, and Pause (Training) has 0px horizontal overflow.
    //     2) 400% zoom (320x256) & 568x320 touch landscape: VS splash clears keyboard cue, 4P HUD uses
    //        2x2 grid (cards >= 130px wide), and touch landscape 4P cards stay clear of stick & buttons.
    //     3) Gamepad hint bar reserves bottom clearance so it never overlaps CSS port cards or Results actions.
    //     4) Forced-colors: HUD timer/banner stay opaque with border over 3D/2D canvas, Results winner/crown
    //        are Highlight-distinct, and disabled CSS Start ("Need 2+ Teams") uses GrayText.
    //     5) Online modal Escape works while #online-invite-link is focused; reduced-motion freezes Title
    //        attract brawl, disables readyPulse, and suppresses damage % white-flash; 4P Teams CSS port
    //        buttons have unique player-scoped aria-labels.
    {
      // 1) 200% text scaling (1280x720 @ 32px root)
      const t6 = await openFrame({ viewport: { width: 1280, height: 720 } });
      await t6.frame.addStyleTag({ content: 'html { font-size: 32px !important; }' });
      await t6.page.waitForTimeout(80);

      await t6.frame.evaluate(() => {
        window.__BIZARRO_MELEE__.startMode('training', 'arguefield');
        const m = window.__BIZARRO_MELEE__.getMatch();
        if (m) { m.status = 'playing'; m.introTimer = 0; }
        const feed = document.getElementById('hud-tech-feed');
        if (feed) feed.innerHTML = '<div class="tech-pill">WAVEDASH</div>';
      });
      await t6.page.waitForTimeout(100);
      const tr200 = await t6.frame.evaluate(() => {
        const top = document.querySelector('.hud-top').getBoundingClientRect();
        const bar = document.getElementById('hud-training-bar').getBoundingClientRect();
        const feed = document.getElementById('hud-tech-feed').getBoundingClientRect();
        return { topB: Math.round(top.bottom), barT: Math.round(bar.top), barB: Math.round(bar.bottom), feedT: Math.round(feed.top) };
      });
      assert.ok(tr200.barT >= tr200.topB && tr200.feedT >= tr200.barB,
        `200% text Training HUD overlap: ${JSON.stringify(tr200)}`);

      await t6.frame.click('#btn-hud-pause');
      await t6.page.waitForTimeout(100);
      const pause200 = await t6.frame.evaluate(() => {
        const card = document.querySelector('#screen-pause .modal-card');
        return { overflowX: card.scrollWidth - card.clientWidth, cardW: Math.round(card.getBoundingClientRect().width) };
      });
      assert.ok(pause200.overflowX <= 1, `200% text Pause Training overflows horizontally: ${JSON.stringify(pause200)}`);

      await t6.frame.evaluate(() => {
        window.__BIZARRO_MELEE__.startMode('homerun');
        const m = window.__BIZARRO_MELEE__.getMatch();
        if (m) { m.status = 'playing'; m.introTimer = 0; }
      });
      await t6.page.waitForTimeout(100);
      const hr200 = await t6.frame.evaluate(() => ({
        topB: Math.round(document.querySelector('.hud-top').getBoundingClientRect().bottom),
        hrT: Math.round(document.getElementById('hud-homerun').getBoundingClientRect().top),
      }));
      assert.ok(hr200.hrT >= hr200.topB, `200% text Home-Run HUD overlaps top bar: ${JSON.stringify(hr200)}`);

      // Also verify 1920x1080 @ 32px root (where 3vw timer scales past 1.35rem)
      await t6.page.setViewportSize({ width: 1920, height: 1080 });
      await t6.page.waitForTimeout(80);
      const hr1920 = await t6.frame.evaluate(() => ({
        topB: Math.round(document.querySelector('.hud-top').getBoundingClientRect().bottom),
        hrT: Math.round(document.getElementById('hud-homerun').getBoundingClientRect().top),
      }));
      assert.ok(hr1920.hrT >= hr1920.topB, `1920x1080 200% text Home-Run HUD overlaps top bar: ${JSON.stringify(hr1920)}`);
      await t6.ctx.close();

      // 2a) 400% zoom (320x256) Quick Fight splash/cue + 4P HUD 2x2 grid
      const z6 = await openFrame({ viewport: { width: 320, height: 256 } });
      await z6.frame.click('#btn-quick-fight');
      await z6.frame.waitForFunction(() => Boolean(window.__BIZARRO_MELEE__.getMatch()), { timeout: 5000 });
      await z6.frame.evaluate(() => {
        const m = window.__BIZARRO_MELEE__.getMatch();
        if (m) { m.status = 'intro'; m.introTimer = 90; }
      });
      await z6.frame.waitForFunction(() => {
        const sp = document.getElementById('hud-vs-splash');
        const cue = document.getElementById('hud-kb-cue');
        return sp && !sp.hidden && sp.getBoundingClientRect().height > 0
          && cue && !cue.hidden && cue.getBoundingClientRect().height > 0;
      }, { timeout: 3000 });
      const splash320 = await z6.frame.evaluate(() => {
        const sp = document.getElementById('hud-vs-splash');
        const cue = document.getElementById('hud-kb-cue');
        const sr = sp.getBoundingClientRect();
        const cr = cue.getBoundingClientRect();
        const topB = Math.round(document.querySelector('.hud-top').getBoundingClientRect().bottom);
        return {
          splashHidden: sp.hidden,
          splashH: Math.round(sr.height),
          splashT: Math.round(sr.top),
          splashB: Math.round(sr.bottom),
          cueHidden: cue.hidden,
          cueH: Math.round(cr.height),
          cueT: Math.round(cr.top),
          topB,
        };
      });
      assert.ok(!splash320.splashHidden && splash320.splashH > 0 && !splash320.cueHidden && splash320.cueH > 0
        && splash320.splashT >= splash320.topB && splash320.splashB <= splash320.cueT,
        `320x256 VS Splash missing or overlaps top/keyboard cue: ${JSON.stringify(splash320)}`);

      await z6.frame.evaluate(() => {
        window.__BIZARRO_MELEE__.setTeamBattle(false, 4);
        window.__BIZARRO_MELEE__.startMode('vs-stock', 'final-obligation');
        const m = window.__BIZARRO_MELEE__.getMatch();
        if (m) { m.status = 'playing'; m.introTimer = 0; }
      });
      await z6.page.waitForTimeout(100);
      const hud320 = await z6.frame.evaluate(() => [...document.querySelectorAll('.hud-card')].map((c) => ({
        w: Math.round(c.getBoundingClientRect().width),
        metaW: Math.round(c.querySelector('.hud-card-meta').getBoundingClientRect().width),
        overflowX: c.scrollWidth - c.clientWidth,
      })));
      assert.ok(hud320.length === 4 && hud320.every((c) => c.w >= 130 && c.metaW >= 70 && c.overflowX <= 1),
        `320x256 4P HUD cards crushed/overflowing: ${JSON.stringify(hud320)}`);
      await z6.ctx.close();

      // 2b) 568x320 touch landscape 4P HUD clearance
      const tl6 = await openFrame({ viewport: { width: 568, height: 320 }, hasTouch: true, isMobile: true });
      await tl6.frame.evaluate(() => {
        window.__BIZARRO_MELEE__.setTeamBattle(false, 4);
        window.__BIZARRO_MELEE__.startMode('vs-stock', 'final-obligation');
        const m = window.__BIZARRO_MELEE__.getMatch();
        if (m) { m.status = 'playing'; m.introTimer = 0; }
      });
      await tl6.page.waitForTimeout(140);
      const tlCards = await tl6.frame.evaluate(() => {
        const stick = document.getElementById('touch-stick-zone').getBoundingClientRect();
        const tbtns = document.querySelector('.touch-buttons').getBoundingClientRect();
        const cards = [...document.querySelectorAll('.hud-card')].map((c) => {
          const r = c.getBoundingClientRect();
          return { l: Math.round(r.left), r: Math.round(r.right), w: Math.round(r.width) };
        });
        return { stickR: Math.round(stick.right), tbtnsL: Math.round(tbtns.left), cards };
      });
      assert.ok(tlCards.cards.every((c) => c.l >= tlCards.stickR && c.r <= tlCards.tbtnsL),
        `568x320 touch landscape 4P HUD overlaps touch controls: ${JSON.stringify(tlCards)}`);
      await tl6.ctx.close();

      // 3) Gamepad hint bar clearance on CSS & Results (real mocked gamepad)
      const gp6 = await openFrame({ viewport: { width: 1280, height: 720 } });
      await gp6.frame.evaluate(() => {
        const btns = Array.from({ length: 16 }, () => ({ pressed: false, touched: false, value: 0 }));
        const pad = { id: 'Xbox Wireless Controller (STANDARD GAMEPAD)', index: 0, connected: true, mapping: 'standard', axes: [0, 0, 0, 0], buttons: btns, timestamp: 1 };
        Object.defineProperty(navigator, 'getGamepads', { value: () => [pad], configurable: true });
      });
      await gp6.frame.click('#btn-vs-mode');
      await gp6.page.waitForTimeout(150);
      const gpCss = await gp6.frame.evaluate(() => ({
        padHintAttr: document.body.dataset.padHint,
        barHidden: document.getElementById('pad-hint-bar').hidden,
        barTop: Math.round(document.getElementById('pad-hint-bar').getBoundingClientRect().top),
        portsBottom: Math.round(document.getElementById('css-ports').getBoundingClientRect().bottom),
      }));
      assert.equal(gpCss.padHintAttr, '1', `Expected body[data-pad-hint="1"] on CSS: ${JSON.stringify(gpCss)}`);
      assert.ok(!gpCss.barHidden && gpCss.portsBottom <= gpCss.barTop,
        `#pad-hint-bar overlaps #css-ports: ${JSON.stringify(gpCss)}`);

      await gp6.frame.evaluate(() => {
        window.__BIZARRO_MELEE__.startMode('vs-stock', 'final-obligation');
        const m = window.__BIZARRO_MELEE__.getMatch();
        m.status = 'ended'; m.winnerPort = 0; m.endTimer = 1;
      });
      await gp6.frame.waitForFunction(() => window.__BIZARRO_MELEE__.getState().screen === 'results', { timeout: 3000 });
      await gp6.page.waitForTimeout(120);
      const gpRes = await gp6.frame.evaluate(() => ({
        barHidden: document.getElementById('pad-hint-bar').hidden,
        barTop: Math.round(document.getElementById('pad-hint-bar').getBoundingClientRect().top),
        actionsBottom: Math.round(document.querySelector('.results-actions').getBoundingClientRect().bottom),
      }));
      assert.ok(!gpRes.barHidden && gpRes.actionsBottom <= gpRes.barTop,
        `#pad-hint-bar overlaps .results-actions: ${JSON.stringify(gpRes)}`);
      await gp6.frame.addStyleTag({ content: 'html { font-size: 32px !important; }' });
      await gp6.page.waitForTimeout(80);
      const gpRes200 = await gp6.frame.evaluate(() => ({
        barTop: Math.round(document.getElementById('pad-hint-bar').getBoundingClientRect().top),
        actionsBottom: Math.round(document.querySelector('.results-actions').getBoundingClientRect().bottom),
      }));
      assert.ok(gpRes200.actionsBottom <= gpRes200.barTop,
        `200% text #pad-hint-bar overlaps .results-actions: ${JSON.stringify(gpRes200)}`);
      await gp6.ctx.close();

      // 4) Forced-colors: opaque HUD timer/banner, Results winner/crown highlight, disabled button GrayText
      const fc6 = await openFrame({ viewport: { width: 1280, height: 720 }, forcedColors: 'active' });
      await fc6.frame.click('#btn-vs-mode');
      await fc6.page.waitForTimeout(80);
      await fc6.frame.evaluate(() => window.__BIZARRO_MELEE__.setTeamBattle(true, 4));
      await fc6.page.waitForTimeout(80);
      const fcDisabled = await fc6.frame.evaluate(() => {
        const enabledCol = getComputedStyle(document.getElementById('btn-css-start')).color;
        for (let guard = 0; guard < 12; guard++) {
          const nonRed = [...document.querySelectorAll('.team-btn')].find((b) => !b.textContent.includes('RED'));
          if (!nonRed) break;
          nonRed.click();
        }
        const start = document.getElementById('btn-css-start');
        const cs = getComputedStyle(start);
        return { disabled: start.disabled, enabledCol, disabledCol: cs.color, border: cs.borderColor };
      });
      assert.ok(fcDisabled.disabled && fcDisabled.disabledCol !== fcDisabled.enabledCol,
        `Forced-colors disabled #btn-css-start must use distinct GrayText: ${JSON.stringify(fcDisabled)}`);

      await fc6.frame.evaluate(() => {
        window.__BIZARRO_MELEE__.setTeamBattle(false, 2);
        window.__BIZARRO_MELEE__.startMode('vs-stock', 'final-obligation');
        const m = window.__BIZARRO_MELEE__.getMatch();
        if (m) { m.status = 'playing'; m.introTimer = 0; }
        document.getElementById('hud-banner').hidden = false;
      });
      await fc6.page.waitForTimeout(100);
      const fcHud6 = await fc6.frame.evaluate(() => {
        const t = getComputedStyle(document.getElementById('hud-timer'));
        const b = getComputedStyle(document.getElementById('hud-banner'));
        return { timerBg: t.backgroundColor, timerBw: t.borderTopWidth, bannerBg: b.backgroundColor, bannerBw: b.borderTopWidth };
      });
      const isOpaque = (bg) => !/rgba\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*,\s*0\s*\)/.test(bg);
      assert.ok(isOpaque(fcHud6.timerBg) && fcHud6.timerBw !== '0px' && isOpaque(fcHud6.bannerBg) && fcHud6.bannerBw !== '0px',
        `Forced-colors HUD timer/banner must be opaque with border: ${JSON.stringify(fcHud6)}`);

      await fc6.frame.evaluate(() => {
        const m = window.__BIZARRO_MELEE__.getMatch();
        m.status = 'ended'; m.winnerPort = 0; m.endTimer = 1;
      });
      await fc6.frame.waitForFunction(() => window.__BIZARRO_MELEE__.getState().screen === 'results', { timeout: 3000 });
      const fcRes6 = await fc6.frame.evaluate(() => {
        const cardBg = getComputedStyle(document.querySelector('.results-card-podium')).backgroundColor;
        const winBorderW = getComputedStyle(document.querySelector('.result-stat-card.result-winner')).borderTopWidth;
        const crownBg = getComputedStyle(document.querySelector('.result-crown')).backgroundColor;
        return { cardBg, winBorderW, crownBg };
      });
      assert.ok(fcRes6.winBorderW === '3px' && fcRes6.crownBg !== fcRes6.cardBg,
        `Forced-colors Results winner/crown must be Highlight-distinct: ${JSON.stringify(fcRes6)}`);

      // Verify forced-colors bordered timer clears Training bar & Home-Run banner
      await fc6.frame.evaluate(() => {
        window.__BIZARRO_MELEE__.startMode('training', 'arguefield');
        const m = window.__BIZARRO_MELEE__.getMatch();
        if (m) { m.status = 'playing'; m.introTimer = 0; }
      });
      await fc6.page.waitForTimeout(80);
      const fcTr = await fc6.frame.evaluate(() => ({
        topB: Math.round(document.querySelector('.hud-top').getBoundingClientRect().bottom),
        barT: Math.round(document.getElementById('hud-training-bar').getBoundingClientRect().top),
      }));
      assert.ok(fcTr.barT >= fcTr.topB, `Forced-colors Training bar overlaps bordered timer: ${JSON.stringify(fcTr)}`);
      await fc6.frame.evaluate(() => {
        window.__BIZARRO_MELEE__.startMode('homerun');
        const m = window.__BIZARRO_MELEE__.getMatch();
        if (m) { m.status = 'playing'; m.introTimer = 0; }
      });
      await fc6.page.waitForTimeout(80);
      const fcHr = await fc6.frame.evaluate(() => ({
        topB: Math.round(document.querySelector('.hud-top').getBoundingClientRect().bottom),
        hrT: Math.round(document.getElementById('hud-homerun').getBoundingClientRect().top),
      }));
      assert.ok(fcHr.hrT >= fcHr.topB, `Forced-colors Home-Run banner overlaps bordered timer: ${JSON.stringify(fcHr)}`);
      await fc6.ctx.close();

      // 5) Online Escape from #online-invite-link, reduced-motion attract freeze + pctFlash, & CSS port ARIA
      const rm6 = await openFrame({ viewport: { width: 1280, height: 720 }, reducedMotion: 'reduce' });
      const af1 = await rm6.frame.evaluate(() => window.__BIZARRO_MELEE__.getState().attractFrame);
      await rm6.page.waitForTimeout(250);
      const af2 = await rm6.frame.evaluate(() => window.__BIZARRO_MELEE__.getState().attractFrame);
      assert.equal(af1, af2, `Reduced-motion must freeze Title background attract brawl (${af1} -> ${af2})`);

      // Online Escape while text input is focused
      await rm6.frame.evaluate(() => {
        window.__BIZARRO_MELEE__.openScreen('online');
        document.getElementById('online-invite-wrap').hidden = false;
        document.getElementById('online-invite-link').value = 'https://dpad.games/play/bizarro-melee?room=TEST';
      });
      await rm6.page.waitForTimeout(80);
      await rm6.frame.locator('#online-invite-link').focus();
      await rm6.page.keyboard.press('Escape');
      await rm6.frame.waitForFunction(() => window.__BIZARRO_MELEE__.getState().screen === 'title', { timeout: 3000 });

      // 4P Teams CSS unique player-scoped aria-labels + reduced-motion ready banner
      await rm6.frame.click('#btn-vs-mode');
      await rm6.page.waitForTimeout(80);
      await rm6.frame.evaluate(() => window.__BIZARRO_MELEE__.setTeamBattle(true, 4));
      await rm6.page.waitForTimeout(80);
      const cssA11y6 = await rm6.frame.evaluate(() => {
        const ready = document.getElementById('css-ready-banner');
        ready.hidden = false;
        const readyAnim = getComputedStyle(ready).animationName;
        const btns = [...document.querySelectorAll('#css-ports .port-controls button')];
        const labels = btns.map((b) => b.getAttribute('aria-label') || '');
        const unique = new Set(labels);
        const labelInName = btns.every((b) => {
          const vis = (b.textContent || '').trim().toLowerCase();
          const acc = (b.getAttribute('aria-label') || '').toLowerCase();
          return vis && acc.includes(vis);
        });
        return { readyAnim, total: labels.length, uniqueCount: unique.size, allScoped: labels.every((l) => /P[1-4]/.test(l)), labelInName };
      });
      assert.equal(cssA11y6.readyAnim, 'none', `Reduced-motion must disable .css-ready-banner animation (${cssA11y6.readyAnim})`);
      assert.ok(cssA11y6.total >= 11 && cssA11y6.uniqueCount === cssA11y6.total && cssA11y6.allScoped && cssA11y6.labelInName,
        `4P Teams CSS port buttons must have unique player-scoped WCAG 2.5.3 aria-labels: ${JSON.stringify(cssA11y6)}`);

      // Reduced-motion suppresses damage % white-flash on hit
      await rm6.frame.evaluate(() => {
        window.__BIZARRO_MELEE__.setTeamBattle(false, 2);
        window.__BIZARRO_MELEE__.startMode('vs-stock', 'final-obligation');
        const m = window.__BIZARRO_MELEE__.getMatch();
        if (m) { m.status = 'playing'; m.introTimer = 0; m.fighters[0].percent = 145; }
      });
      await rm6.page.waitForTimeout(80);
      const pctColRm = await rm6.frame.evaluate(() => {
        const m = window.__BIZARRO_MELEE__.getMatch();
        m.fighters[0].percent = 160;
        return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => {
          resolve(getComputedStyle(document.querySelector('.hud-pct')).color);
        })));
      });
      assert.notEqual(pctColRm, 'rgb(255, 255, 255)', `Reduced-motion must suppress damage % white-flash (${pctColRm})`);
      await rm6.ctx.close();

      console.log(`PASS: Wave-6 Design/HUD/A11y verified (200% text Training/HomeRun/Pause 0 overlap & ${pause200.overflowX}px overflow; 320x256 splash/cue & 4P ${hud320[0].w}px cards; 568x320 touch 4P clear; pad-hint-bar clear; forced-colors timer/banner/winner/disabled; Online Escape; reduced-motion freeze/no-flash; 4P port ARIA)`);
    }

    // B9. HUD stacking, short-landscape intro clearance, narrow Training top-bar, contrast & ARIA:
    //     1) #screen-hud isolates its internal z-index layers (Training bar z:4, Tech feed z:15) inside
    //        a stacking context strictly below .screen-modal (Pause z:20), while staying below #pad-hint-bar (z:40).
    //     2) Short landscape (640x360, keyboard & touch): intro #hud-vs-splash stays clear of #hud-training-bar,
    //        #hud-homerun, #hud-fighters, and touch action buttons (.touch-sh / .touch-buttons).
    //     3) Narrow viewports (480x800 non-touch & 390x844 touch live/paused): Training top-bar right buttons
    //        never overlap #hud-timer.
    //     4) Primary CTA (.btn-primary), mode badge (.mode-badge), and ready banner (.css-ready-banner) hit
    //        >= 4.5:1 WCAG AA contrast on every gradient stop, and #touch-stick-zone / #hud-banner / hitbox
    //        toggle buttons expose valid ARIA roles/attributes.
    {
      // 1) Pause modal stacking order, WCAG AA contrast, and ARIA semantics on desktop (1280x800)
      const d9 = await openFrame({ viewport: { width: 1280, height: 800 } });
      const initialAria = await d9.frame.evaluate(() => ({
        stickRole: document.getElementById('touch-stick-zone')?.getAttribute('role'),
        stickRoledesc: document.getElementById('touch-stick-zone')?.getAttribute('aria-roledescription'),
        bannerRole: document.getElementById('hud-banner')?.getAttribute('role'),
        bannerLive: document.getElementById('hud-banner')?.getAttribute('aria-live'),
        bannerAtomic: document.getElementById('hud-banner')?.getAttribute('aria-atomic'),
        hudHbPressed: document.getElementById('btn-hud-hitboxes')?.getAttribute('aria-pressed'),
        pauseHbPressed: document.getElementById('btn-pause-hitboxes')?.getAttribute('aria-pressed'),
      }));
      assert.equal(initialAria.stickRole, 'group', `#touch-stick-zone must have a valid ARIA role: ${JSON.stringify(initialAria)}`);
      assert.equal(initialAria.stickRoledesc, 'virtual joystick', `#touch-stick-zone must expose aria-roledescription: ${JSON.stringify(initialAria)}`);
      assert.equal(initialAria.bannerRole, 'status', `#hud-banner must expose role="status": ${JSON.stringify(initialAria)}`);
      assert.equal(initialAria.bannerLive, 'polite', `#hud-banner must expose aria-live="polite": ${JSON.stringify(initialAria)}`);
      assert.equal(initialAria.bannerAtomic, 'true', `#hud-banner must expose aria-atomic="true": ${JSON.stringify(initialAria)}`);
      assert.equal(initialAria.hudHbPressed, 'false', `#btn-hud-hitboxes should start with aria-pressed="false"`);
      assert.equal(initialAria.pauseHbPressed, 'false', `#btn-pause-hitboxes should start with aria-pressed="false"`);

      await d9.frame.click('#btn-vs-mode');
      await d9.page.waitForTimeout(80);
      const ctaContrasts = await d9.frame.evaluate(() => {
        const ready = document.getElementById('css-ready-banner');
        const wasHidden = ready.hidden;
        ready.hidden = false;
        const parse = (s) => {
          const m = s?.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
          return m ? { r: +m[1], g: +m[2], b: +m[3], a: m[4] === undefined ? 1 : +m[4] } : null;
        };
        const blend = (fg, bg) => ({
          r: fg.r * fg.a + bg.r * (1 - fg.a),
          g: fg.g * fg.a + bg.g * (1 - fg.a),
          b: fg.b * fg.a + bg.b * (1 - fg.a),
          a: 1,
        });
        const lum = (c) => {
          const [r, g, b] = [c.r, c.g, c.b].map((v) => {
            const x = v / 255;
            return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
          });
          return 0.2126 * r + 0.7152 * g + 0.0722 * b;
        };
        const ratio = (a, b) => {
          const l1 = lum(a), l2 = lum(b);
          return +((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)).toFixed(2);
        };
        const darkBackdrop = { r: 16, g: 14, b: 34, a: 1 };
        const res = ['#btn-css-start', '#css-mode-badge', '#css-ready-banner'].map((sel) => {
          const st = getComputedStyle(document.querySelector(sel));
          const fg = parse(st.color);
          const stops = [...st.backgroundImage.matchAll(/rgba?\(\d+,\s*\d+,\s*\d+(?:,\s*[\d.]+)?\)/g)]
            .map((m) => blend(parse(m[0]), darkBackdrop));
          const ratios = stops.map((s) => ratio(fg, s));
          return { sel, minRatio: Math.min(...ratios), ratios };
        });
        ready.hidden = wasHidden;
        return res;
      });
      for (const c of ctaContrasts) {
        assert.ok(c.ratios.length >= 2 && c.minRatio >= 4.5,
          `WCAG AA contrast failure on ${c.sel}: ${JSON.stringify(c)}`);
      }

      // Pause modal stacking context strictly above #screen-hud (isolating Training bar & Tech feed)
      await d9.frame.evaluate(() => window.__BIZARRO_MELEE__.startMode('training', 'arguefield'));
      await d9.page.waitForTimeout(100);
      await d9.frame.click('#btn-hud-pause');
      await d9.page.waitForTimeout(80);
      const stackZ = await d9.frame.evaluate(() => {
        const z = (id) => getComputedStyle(document.getElementById(id)).zIndex;
        return {
          hud: z('screen-hud'),
          pause: z('screen-pause'),
          padHint: z('pad-hint-bar'),
        };
      });
      assert.ok(
        stackZ.hud !== 'auto' && stackZ.pause !== 'auto' && stackZ.padHint !== 'auto'
        && Number(stackZ.hud) < Number(stackZ.pause) && Number(stackZ.pause) < Number(stackZ.padHint),
        `#screen-hud must form a stacking context below #screen-pause and #pad-hint-bar: ${JSON.stringify(stackZ)}`
      );
      await d9.ctx.close();

      // 2) Short landscape (640x360 kb & touch, plus 568x320 touch): VS splash clear of Training bar,
      //    Home-Run/Multi-Man meter, fighters, and touch controls (with pinned introTimer so timing never flakes).
      const pinIntroAndCheck = async (sl, topElId, expectTouch) => {
        await sl.frame.evaluate(() => {
          const m = window.__BIZARRO_MELEE__.getMatch();
          if (m) { m.status = 'intro'; m.introTimer = 90; }
        });
        await sl.frame.waitForFunction(() => {
          const sp = document.getElementById('hud-vs-splash');
          return sp && !sp.hidden && sp.getBoundingClientRect().height > 0;
        }, { timeout: 3000 });
        return sl.frame.evaluate(({ topElId: tid, expectTouch: et }) => {
          const sp = document.getElementById('hud-vs-splash');
          const vs = sp.getBoundingClientRect();
          const topEl = document.getElementById(tid);
          const topR = topEl.getBoundingClientRect();
          const fighters = document.getElementById('hud-fighters').getBoundingClientRect();
          const hit = (a, b) => Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1
            && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1;
          let touchHidden = true;
          let overlapsTouch = false;
          if (et) {
            const tc = document.getElementById('touch-controls');
            touchHidden = !tc || tc.hidden;
            if (!touchHidden) {
              const stick = document.getElementById('touch-stick-zone').getBoundingClientRect();
              const tbtns = document.querySelector('.touch-buttons').getBoundingClientRect();
              overlapsTouch = hit(vs, stick) || hit(vs, tbtns);
            }
          }
          return {
            vsHidden: sp.hidden,
            vsW: Math.round(vs.width),
            topHidden: topEl.hidden,
            topB: Math.round(topR.bottom),
            vsT: Math.round(vs.top),
            vsB: Math.round(vs.bottom),
            fT: Math.round(fighters.top),
            touchHidden,
            overlapsTouch,
          };
        }, { topElId, expectTouch });
      };

      for (const hasTouch of [false, true]) {
        const tag = hasTouch ? '640x360-touch' : '640x360-kb';
        const sl = await openFrame({ viewport: { width: 640, height: 360 }, hasTouch, isMobile: hasTouch });
        await sl.frame.evaluate(() => window.__BIZARRO_MELEE__.startMode('training', 'arguefield'));
        const tr = await pinIntroAndCheck(sl, 'hud-training-bar', hasTouch);
        assert.ok(!tr.vsHidden && tr.vsW > 0 && !tr.topHidden && tr.vsT >= tr.topB && tr.vsB <= tr.fT
          && (!hasTouch || (!tr.touchHidden && !tr.overlapsTouch)),
          `${tag} Training VS splash collision: ${JSON.stringify(tr)}`);

        await sl.frame.evaluate(() => window.__BIZARRO_MELEE__.startMode('homerun'));
        const hr = await pinIntroAndCheck(sl, 'hud-homerun', hasTouch);
        assert.ok(!hr.vsHidden && hr.vsW > 0 && !hr.topHidden && hr.vsT >= hr.topB && hr.vsB <= hr.fT
          && (!hasTouch || (!hr.touchHidden && !hr.overlapsTouch)),
          `${tag} Home-Run VS splash collision: ${JSON.stringify(hr)}`);

        await sl.frame.evaluate(() => window.__BIZARRO_MELEE__.startMode('multiman', 'arguefield'));
        const mm = await pinIntroAndCheck(sl, 'hud-homerun', hasTouch);
        assert.ok(!mm.vsHidden && mm.vsW > 0 && !mm.topHidden && mm.vsT >= mm.topB && mm.vsB <= mm.fT
          && (!hasTouch || (!mm.touchHidden && !mm.overlapsTouch)),
          `${tag} Multi-Man VS splash collision: ${JSON.stringify(mm)}`);

        if (hasTouch) {
          await sl.frame.evaluate(() => {
            window.__BIZARRO_MELEE__.setTeamBattle(false, 4);
            window.__BIZARRO_MELEE__.startMode('vs-stock', 'arguefield');
          });
          const fp = await pinIntroAndCheck(sl, 'hud-timer', true);
          assert.ok(!fp.vsHidden && fp.vsW > 0 && !fp.touchHidden && !fp.overlapsTouch && fp.vsT >= fp.topB && fp.vsB <= fp.fT,
            `${tag} 4P VS splash collision: ${JSON.stringify(fp)}`);
        }
        await sl.ctx.close();
      }

      // Also verify 568x320 touch Training intro stays clear of Training bar, stick, and touch buttons
      const sl568 = await openFrame({ viewport: { width: 568, height: 320 }, hasTouch: true, isMobile: true });
      await sl568.frame.evaluate(() => window.__BIZARRO_MELEE__.startMode('training', 'arguefield'));
      const tr568 = await pinIntroAndCheck(sl568, 'hud-training-bar', true);
      assert.ok(!tr568.vsHidden && tr568.vsW > 0 && !tr568.topHidden && !tr568.touchHidden
        && tr568.vsT >= tr568.topB && tr568.vsB <= tr568.fT && !tr568.overlapsTouch,
        `568x320-touch Training VS splash collision: ${JSON.stringify(tr568)}`);
      await sl568.ctx.close();

      // 3) Narrow Training Lab top bar (480x800 & 640x360 non-touch, 390x844 touch live + paused) never overlaps #hud-timer or Training bar
      for (const [w, h, hasTouch] of [[480, 800, false], [640, 360, false], [390, 844, true]]) {
        const nw = await openFrame({ viewport: { width: w, height: h }, hasTouch, isMobile: hasTouch });
        await nw.frame.evaluate(() => window.__BIZARRO_MELEE__.startMode('training', 'arguefield'));
        await nw.page.waitForTimeout(100);
        const checkTop = () => nw.frame.evaluate(() => {
          const top = document.querySelector('.hud-top').getBoundingClientRect();
          const bar = document.getElementById('hud-training-bar').getBoundingClientRect();
          const t = document.getElementById('hud-timer').getBoundingClientRect();
          const r = document.querySelector('.hud-top-right').getBoundingClientRect();
          return { topB: Math.round(top.bottom), barT: Math.round(bar.top), timerR: Math.round(t.right), rightL: Math.round(r.left) };
        });
        const liveTop = await checkTop();
        assert.ok(liveTop.rightL >= liveTop.timerR && liveTop.barT >= liveTop.topB,
          `${w}x${h} live Training HUD top overlap: ${JSON.stringify(liveTop)}`);
        await nw.frame.click('#btn-hud-pause');
        await nw.page.waitForTimeout(80);
        const pausedTop = await checkTop();
        assert.ok(pausedTop.rightL >= pausedTop.timerR && pausedTop.barT >= pausedTop.topB,
          `${w}x${h} paused Training HUD top overlap: ${JSON.stringify(pausedTop)}`);
        await nw.ctx.close();
      }

      console.log(`PASS: B9 HUD/UI & A11y verified (Pause stacking z:${stackZ.hud}<${stackZ.pause}<${stackZ.padHint}; 640x360 kb/touch & 568x320 touch Training/Home-Run/Multi-Man/4P VS splash clear; narrow 480px/640px/390px Training timer clear; CTA/badge contrast >= ${Math.min(...ctaContrasts.map((c) => c.minRatio))}:1; ARIA roles/live/atomic/pressed)`);
    }

    // C. Denied localStorage still plays
    const noStore = await openFrame({}, true, false);
    await noStore.frame.evaluate(() => window.__BIZARRO_MELEE__.startQuickMatch());
    await noStore.frame.waitForFunction(() => (window.__BIZARRO_MELEE__.getMatch()?.frame || 0) > 5, null, { timeout: 5000 });
    assert.ok((await noStore.frame.evaluate(() => window.__BIZARRO_MELEE__.getMatch()?.frame || 0)) > 5);
    await noStore.ctx.close();
    console.log('PASS: Storage-denied sandbox plays cleanly');

    // D. Legacy opaque-origin sandbox (sandbox="allow-scripts") still plays
    const leg = await openFrame({}, false, true);
    await leg.frame.evaluate(() => window.__BIZARRO_MELEE__.startQuickMatch());
    await leg.frame.waitForFunction(() => (window.__BIZARRO_MELEE__.getMatch()?.frame || 0) > 5, null, { timeout: 5000 });
    assert.ok((await leg.frame.evaluate(() => window.__BIZARRO_MELEE__.getMatch()?.frame || 0)) > 5);
    await leg.ctx.close();
    console.log('PASS: Strict legacy opaque-origin sandbox plays cleanly');

    await runKeyboardCueBrowserChecks(openFrame);

    // D1. A records save with bad field types must not poison career stats. NaN/Infinity are written
    //     back as null by JSON.stringify, and a string total turns `+=` into string concatenation.
    {
      const seedRecords = {
        fn: (raw) => { try { localStorage.setItem('bizarro-melee:v1:save:records', raw); } catch {} },
        arg: '{"matchesWon":null,"kosScored":"12","wavedashes":-5,"classicClears":{},"homerunBest":"abc",'
          + '"classicBest":5000,"targetsBestMs":null,"multimanBest":7,"clearedEvents":"oops",'
          + '"__proto__":{"polluted":true}}',
      };
      const rec = await openFrame({ __initScript: seedRecords });
      await rec.frame.locator('#btn-leaderboards').click();
      const summary = await rec.frame.evaluate(() => document.getElementById('records-summary').textContent);
      assert.ok(!/null|NaN|undefined|abc/.test(summary), `Records summary shows corrupt values: ${summary}`);
      assert.ok(summary.includes('7 KOs'), `Valid fields in the same save must survive: ${summary}`);
      await rec.frame.evaluate(() => window.__BIZARRO_MELEE__.startQuickMatch());
      await rec.page.waitForTimeout(300);
      await rec.frame.evaluate(() => window.__BIZARRO_MELEE__.showResults());
      await rec.page.waitForTimeout(300);
      const saved = JSON.parse(await rec.frame.evaluate(() => localStorage.getItem('bizarro-melee:v1:save:records')));
      for (const k of ['matchesWon', 'kosScored', 'wavedashes', 'classicClears', 'homerunBest', 'classicBest', 'targetsBestMs', 'multimanBest']) {
        assert.ok(Number.isFinite(saved[k]) && saved[k] >= 0, `Saved records.${k} must be a non-negative number, got ${JSON.stringify(saved[k])}`);
      }
      assert.equal(saved.kosScored, 0, 'String KO total must not concatenate ("12" + 0 = "120")');
      assert.equal(saved.classicBest, 5000);
      assert.equal(saved.multimanBest, 7);
      assert.ok(Array.isArray(saved.clearedEvents), 'clearedEvents must be saved as an array');
      assert.equal(Object.getPrototypeOf(saved), Object.prototype);
      assert.equal(await rec.frame.evaluate(() => ({}).polluted), undefined);
      await rec.ctx.close();
      console.log('PASS: Corrupted records save is cleaned on load; career stats stay numeric');
    }

    // D1b. Opening Training Lab shows hitboxes there but must not flip the saved "Show hitboxes"
    //      setting. Before the fix one visit drew debug boxes over every later VS match and the next
    //      settings save (any volume change) wrote hitboxes: true, so it survived reloads.
    {
      const hb = await openFrame();
      const state = () => hb.frame.evaluate(() => window.__BIZARRO_MELEE__.getState());
      const savedSettings = () => hb.frame.evaluate(() => JSON.parse(localStorage.getItem('bizarro-melee:v1:save:settings') || 'null'));
      assert.equal((await state()).hitboxesVisible, false, 'Hitboxes setting starts off');
      await hb.frame.evaluate(() => {
        document.getElementById('btn-training').click();
        window.__BIZARRO_MELEE__.startMode('training', 'arguefield');
      });
      await hb.page.waitForTimeout(300);
      await hb.frame.evaluate(() => window.__BIZARRO_MELEE__.startQuickMatch());
      await hb.page.waitForTimeout(300);
      assert.equal((await state()).hitboxesVisible, false, 'Visiting Training Lab turned the saved hitbox setting on for VS matches');
      await hb.frame.evaluate(() => {
        const vol = document.getElementById('inp-sfx-vol');
        vol.value = '0.5';
        vol.dispatchEvent(new Event('input'));
      });
      assert.equal((await savedSettings())?.hitboxes, false, 'A later settings save must not persist hitboxes: true after a Training visit');
      // Training still opens with hitboxes on; its HUD toggle is session-only and leaves the saved setting alone.
      await hb.frame.evaluate(() => {
        document.getElementById('btn-training').click();
        window.__BIZARRO_MELEE__.startMode('training', 'arguefield');
      });
      await hb.page.waitForTimeout(300);
      let st = await state();
      assert.equal(st.hitboxesShown, true, 'Training Lab shows hitboxes by default');
      assert.equal(await hb.frame.evaluate(() => document.getElementById('btn-hud-hitboxes').textContent), 'Hitboxes: On');
      await hb.frame.evaluate(() => document.getElementById('btn-hud-hitboxes').click());
      st = await state();
      assert.equal(st.hitboxesShown, false, 'Training HUD toggle hides hitboxes');
      assert.equal(st.hitboxesVisible, false);
      assert.equal((await savedSettings())?.hitboxes, false);
      // A player who turns the setting on in Settings still gets hitboxes in VS, and it is saved.
      await hb.frame.evaluate(() => {
        const box = document.getElementById('inp-hitboxes');
        box.checked = true;
        box.dispatchEvent(new Event('change'));
        window.__BIZARRO_MELEE__.startQuickMatch();
      });
      await hb.page.waitForTimeout(300);
      st = await state();
      assert.equal(st.hitboxesShown, true, 'Settings hitbox toggle applies to VS matches');
      assert.equal((await savedSettings())?.hitboxes, true);
      await hb.ctx.close();
      console.log('PASS: Training Lab hitboxes stay in Training; the saved hitbox setting is untouched');
    }

    // D1c. Reliability wave 2 browser checks:
    //      1) Corrupted settings volumes & empty-array controller binds fall back cleanly on boot.
    //      2) Exiting Classic Arcade to Character Select resets the run to Stage 1 / score 0.
    //      3) Pause -> Controller -> Back preserves Training data-mode, and Escape key-repeat does not unpause.
    //      4) Touch stick & buttons reset cleanly on Pause/Blur with no setPointerCapture errors.
    {
      // 1) Corrupted settings & controller saves
      const seedCorrupt = {
        fn: () => {
          try {
            localStorage.setItem('bizarro-melee:v1:save:settings', '{"sfx":-5,"music":99,"muted":"yes","use3D":123}');
            localStorage.setItem('bizarro-melee:v1:save:controller', '{"keyBinds":{"attack":[],"jump":[]},"padBinds":{"attack":[]}}');
          } catch {}
        },
      };
      const cs = await openFrame({ __initScript: seedCorrupt });
      const volState = await cs.frame.evaluate(() => ({
        sfx: document.getElementById('inp-sfx-vol').value,
        music: document.getElementById('inp-music-vol').value,
        mute: document.getElementById('inp-mute').checked,
      }));
      assert.equal(volState.sfx, '0.8', `Out-of-range settings.sfx must keep default 0.8 (got ${volState.sfx})`);
      assert.equal(volState.music, '0.55', `Out-of-range settings.music must keep default 0.55 (got ${volState.music})`);
      assert.equal(volState.mute, false, 'Non-boolean settings.muted must keep default false');
      await cs.frame.locator('#btn-quick-fight').click();
      await cs.frame.waitForFunction(() => window.__BIZARRO_MELEE__.getMatch()?.status === 'playing', null, { timeout: 8000 });
      await cs.page.keyboard.press('KeyJ');
      await cs.frame.waitForFunction(() => {
        const f0 = window.__BIZARRO_MELEE__.getMatch()?.fighters?.[0];
        return Boolean(f0 && (f0.moveKey || f0.state === 'attack'));
      }, null, { timeout: 3000 }).catch(() => {});
      const attacked = await cs.frame.evaluate(() => {
        const f0 = window.__BIZARRO_MELEE__.getMatch()?.fighters?.[0];
        return Boolean(f0 && (f0.moveKey || f0.state === 'attack'));
      });
      assert.equal(attacked, true, 'Corrupted empty keyBinds.attack must not disable KeyJ attack in match');
      await cs.ctx.close();

      // 2) Classic Arcade exit to Character Select resets run to Stage 1
      const cl = await openFrame();
      await cl.frame.locator('#btn-classic').click();
      await cl.frame.locator('#btn-css-start').click();
      await cl.page.waitForTimeout(150);
      const stage1Hud = await cl.frame.locator('#hud-mode-info').textContent();
      assert.ok(stage1Hud && stage1Hud.includes('CLASSIC 1/5'), `Expected CLASSIC 1/5, got "${stage1Hud}"`);
      // Simulate clearing Stage 1 -> advance to Stage 2
      await cl.frame.evaluate(() => {
        const m = window.__BIZARRO_MELEE__.getMatch();
        m.status = 'ended';
        m.winnerPort = 0;
        m.endTimer = 0;
        window.__BIZARRO_MELEE__.showResults();
      });
      await cl.frame.locator('#btn-results-next').click();
      await cl.page.waitForTimeout(150);
      const stage2Hud = await cl.frame.locator('#hud-mode-info').textContent();
      assert.ok(stage2Hud && stage2Hud.includes('CLASSIC 2/5'), `Expected CLASSIC 2/5, got "${stage2Hud}"`);
      // Pause -> Character Select -> Start Classic again -> must restart at Stage 1!
      await cl.frame.locator('#btn-hud-pause').click();
      await cl.frame.locator('#btn-pause-css').click();
      await cl.frame.locator('#btn-css-start').click();
      await cl.page.waitForTimeout(150);
      const restartedHud = await cl.frame.locator('#hud-mode-info').textContent();
      assert.ok(restartedHud && restartedHud.includes('CLASSIC 1/5'),
        `Returning from Classic to CSS and starting again must reset to CLASSIC 1/5, got "${restartedHud}"`);
      await cl.ctx.close();

      // 3) Pause -> Controller Config -> Back preserves Training data-mode, and Escape repeat does not flicker pause
      const pm = await openFrame();
      await pm.frame.evaluate(() => {
        document.getElementById('btn-training').click();
        window.__BIZARRO_MELEE__.startMode('training', 'arguefield');
      });
      await pm.page.waitForTimeout(150);
      assert.equal(await pm.frame.evaluate(() => document.body.dataset.mode), 'training');
      // Press Escape to pause, then send repeated Escape keydown -> must stay paused!
      await pm.frame.evaluate(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Escape', key: 'Escape', repeat: false, bubbles: true, cancelable: true }));
        window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Escape', key: 'Escape', repeat: true, bubbles: true, cancelable: true }));
      });
      await pm.page.waitForTimeout(80);
      assert.equal(await pm.frame.evaluate(() => window.__BIZARRO_MELEE__.getState().screen), 'pause',
        'Held Escape key-repeat must not immediately unpause the match');
      await pm.frame.locator('#btn-pause-controller').click();
      await pm.page.waitForTimeout(80);
      await pm.frame.locator('#btn-controller-back').click();
      await pm.page.waitForTimeout(80);
      const afterBack = await pm.frame.evaluate(() => ({
        screen: window.__BIZARRO_MELEE__.getState().screen,
        mode: document.body.dataset.mode || '',
      }));
      assert.equal(afterBack.screen, 'pause', 'Back from Controller Config opened via Pause must return to Pause');
      assert.equal(afterBack.mode, 'training', 'Returning to Pause must preserve body[data-mode="training"]');
      await pm.frame.locator('#btn-pause-resume').click();
      await pm.page.waitForTimeout(80);
      assert.equal(await pm.frame.evaluate(() => document.body.dataset.mode || ''), 'training',
        'Resuming Training match after Controller Config must keep body[data-mode="training"]');
      await pm.ctx.close();

      // 4) Touch stick & buttons reset cleanly on Pause/Blur without setPointerCapture errors
      const tc = await openFrame({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
      await tc.frame.locator('#btn-quick-fight').tap();
      await tc.frame.waitForFunction(() => window.__BIZARRO_MELEE__.getMatch()?.status === 'playing', null, { timeout: 8000 });
      const touchHeld = await tc.frame.evaluate(() => {
        const zone = document.getElementById('touch-stick-zone');
        const knob = document.getElementById('touch-stick-knob');
        const btnA = document.querySelector('.touch-btn[data-touch="attack"]');
        const r = zone.getBoundingClientRect();
        zone.dispatchEvent(new PointerEvent('pointerdown', {
          pointerId: 41, pointerType: 'touch', clientX: r.left + r.width / 2 + 35, clientY: r.top + r.height / 2, bubbles: true,
        }));
        btnA.dispatchEvent(new PointerEvent('pointerdown', {
          pointerId: 42, pointerType: 'touch', clientX: 0, clientY: 0, bubbles: true,
        }));
        return { knobTransform: knob.style.transform, aPressed: btnA.classList.contains('pressed') };
      });
      assert.notEqual(touchHeld.knobTransform, 'translate(0px, 0px)', 'Touch stick knob should deflect on pointerdown');
      assert.equal(touchHeld.aPressed, true, 'Touch A button should show pressed state');
      await tc.frame.locator('#btn-hud-pause').tap();
      await tc.page.waitForTimeout(100);
      const touchAfterPause = await tc.frame.evaluate(() => ({
        knobTransform: document.getElementById('touch-stick-knob').style.transform,
        aPressed: document.querySelector('.touch-btn[data-touch="attack"]').classList.contains('pressed'),
      }));
      assert.equal(touchAfterPause.knobTransform, 'translate(0px, 0px)', 'Touch stick knob must recenter on Pause');
      assert.equal(touchAfterPause.aPressed, false, 'Touch button pressed state must clear on Pause');
      await tc.ctx.close();
      console.log('PASS: Reliability wave 2 browser checks (corrupted settings/controller, Classic reset, Pause/Controller/Escape repeat, touch cleanup)');
    }

    // D2. A dpad host call that never settles must not freeze boot (frame loop starts after init + save loads).
    for (const hang of ['init', 'saves.load']) {
      const stub = {
        fn: (which) => {
          const never = () => new Promise(() => {});
          window.dpad = {
            version: 2,
            init: which === 'init' ? never : async () => ({ version: 2, player: { id: 'u-stall', name: 'Stall' } }),
            player: { get: async () => ({ id: 'u-stall', name: 'Stall' }) },
            requestStats: async () => true,
            saves: { load: which === 'saves.load' ? never : async () => null, save: async () => true },
          };
        },
        arg: hang,
      };
      const st = await openFrame({ __initScript: stub });
      await st.frame.evaluate(() => window.__BIZARRO_MELEE__.startQuickMatch());
      let stallFrame = 0;
      for (let i = 0; i < 40 && stallFrame <= 5; i++) {
        await st.page.waitForTimeout(250);
        stallFrame = await st.frame.evaluate(() => window.__BIZARRO_MELEE__.getMatch()?.frame || 0);
      }
      assert.ok(stallFrame > 5, `Hung dpad ${hang} froze the game: Quick Fight stuck at frame ${stallFrame} after 10s`);
      await st.ctx.close();
      console.log(`PASS: Hung dpad host ${hang} still boots and plays (frame ${stallFrame})`);
    }

    // D3. A cloud load slower than the boot timeout on a device with no local copy: boot goes on with
    // default records, but the first finished match must not overwrite the cloud progress with them.
    {
      const slowLoad = {
        fn: () => {
          const cloud = {
            records: JSON.stringify({ matchesWon: 250, kosScored: 900, homerunBest: 777, clearedEvents: ['ev-20xx-mirror', 'ev-giant-hoa'] }),
          };
          window.__cloudSaves = [];
          window.dpad = {
            version: 2,
            init: async () => ({ version: 2, player: { id: 'u-slow', name: 'Slow' } }),
            player: { get: async () => ({ id: 'u-slow', name: 'Slow' }) },
            requestStats: async () => true,
            saves: {
              load: (slot) => new Promise((r) => setTimeout(() => r(cloud[slot] ?? null), 6500)),
              save: async (data, slot) => { cloud[slot] = data; window.__cloudSaves.push({ slot, data }); return true; },
            },
          };
        },
      };
      const sl = await openFrame({ __initScript: slowLoad });
      await sl.frame.waitForFunction(() => window.__BIZARRO_MELEE__?.getState().screen === 'title', null, { timeout: 8000 });
      // Boot only finishes once the timed-out loads return; the match below is played before the cloud answers.
      await sl.frame.waitForFunction(() => window.__BIZARRO_MELEE__.getState().attractFrame > 0, null, { timeout: 9000 });
      await sl.frame.evaluate(() => {
        window.__BIZARRO_MELEE__.startQuickMatch();
        const m = window.__BIZARRO_MELEE__.getMatch();
        m.fighters[0].kos = 2;
        m.status = 'ended';
        m.winnerPort = 0;
        window.__BIZARRO_MELEE__.showResults();
      });
      await sl.page.waitForTimeout(400);
      const early = await sl.frame.evaluate(() => window.__cloudSaves.filter((s) => s.slot === 'records').length);
      assert.equal(early, 0, 'Records must not reach the cloud before the timed-out cloud load has been merged');
      await sl.frame.waitForFunction(() => window.__cloudSaves.some((s) => s.slot === 'records'), null, { timeout: 8000 });
      await sl.page.waitForTimeout(300);
      const lastRecords = await sl.frame.evaluate(() => JSON.parse(window.__cloudSaves.filter((s) => s.slot === 'records').at(-1).data));
      assert.equal(lastRecords.matchesWon, 251, `Cloud wins were overwritten: ${JSON.stringify(lastRecords)}`);
      assert.equal(lastRecords.kosScored, 902, 'KOs from the match are added to the cloud total');
      assert.equal(lastRecords.homerunBest, 777, 'Cloud bests survive');
      assert.deepEqual([...lastRecords.clearedEvents].sort(), ['ev-20xx-mirror', 'ev-giant-hoa'], 'Cleared events survive');
      await sl.ctx.close();
      console.log('PASS: A cloud load slower than the boot timeout is merged, not overwritten, by the first match (251 wins)');
    }

    // E. Live Two-Peer Browser Online Lockstep E2E (Lobby handshake -> Match sync -> Guest Results credit -> Disconnect abort)
    const p2pQueues = { host: { 0: [], 1: [] }, guest: { 0: [], 1: [] } };
    const peerRecords = { host: [], guest: [] };
    const openOnlinePeer = async (role) => {
      const isHost = role === 'host';
      const myId = isHost ? 'user-host' : 'user-guest';
      const peerId = isHost ? 'user-guest' : 'user-host';
      const ctx = await browser.newContext({ viewport: { width: 960, height: 600 } });
      await ctx.exposeFunction('__mockSendP2P', (ch, arr) => {
        const target = isHost ? 'guest' : 'host';
        p2pQueues[target][ch]?.push({ fromUserId: myId, payload: arr });
      });
      await ctx.exposeFunction('__mockDrainP2P', (ch) => {
        const q = p2pQueues[role][ch] || [];
        p2pQueues[role][ch] = [];
        return q;
      });
      await ctx.exposeFunction('__mockRecordStat', (stat, val) => {
        peerRecords[role].push({ stat, val });
      });
      await ctx.addInitScript(({ isHost, myId, peerId }) => {
        const handlers = new Map();
        const emit = (name, data) => { for (const fn of handlers.get(name) || []) fn(data); };
        const inbox = { 0: [], 1: [] };
        window.__emitMockDpad = emit;
        window.__pushMockInbox = (ch, pkt) => inbox[ch].push({ fromUserId: pkt.fromUserId, payload: new Uint8Array(pkt.payload) });
        window.__pushMockInboxBatch = (batch) => {
          for (const [ch, list] of Object.entries(batch)) {
            for (const pkt of list) {
              inbox[Number(ch)].push({ fromUserId: pkt.fromUserId, payload: new Uint8Array(pkt.payload) });
            }
          }
        };
        window.dpad = {
          version: 2,
          on: (name, fn) => { if (!handlers.has(name)) handlers.set(name, []); handlers.get(name).push(fn); },
          init: async () => ({ version: 2, player: { id: myId, name: isHost ? 'HostPlayer' : 'GuestPlayer' } }),
          loadProgress: () => {},
          loadComplete: () => {},
          requestStats: async () => true,
          getStat: async () => 0,
          setStat: async (k, v) => { window.__mockRecordStat(k, v); return true; },
          setAchievement: async () => true,
          storeStats: async () => true,
          uploadLeaderboardScore: async () => true,
          player: { get: async () => ({ id: myId, name: isHost ? 'HostPlayer' : 'GuestPlayer' }) },
          saves: { load: async () => null, save: async () => true },
          lobbies: {
            createLobby: async () => ({ lobbyId: 'lobby-e2e' }),
            listAvailableLobbies: async () => [{ lobbyId: 'lobby-e2e', playerCount: 1, maxPlayers: 2 }],
            joinLobby: async () => ({ lobbyId: 'lobby-e2e' }),
            leaveLobby: async () => true,
            getLobbyInviteLink: async () => 'https://dpad.games/invite/lobby-e2e',
          },
          p2p: {
            getP2PMaxPayloadSize: () => 512,
            broadcastP2PMessage: (ch, _rel, bytes) => {
              window.__mockSendP2P(ch, Array.from(bytes));
              return true;
            },
            drainP2PChannel: (ch) => {
              const out = inbox[ch] || [];
              inbox[ch] = [];
              return out;
            },
          },
        };
      }, { isHost, myId, peerId });
      const page = await ctx.newPage();
      page.on('pageerror', (e) => errors.push(`online-${role} pageerror: ${e.message}`));
      page.on('console', (msg) => { if (msg.type() === 'error') errors.push(`online-${role} console.error: ${msg.text()}`); });
      await page.goto(`${gameUrl}/index.html`);
      await page.waitForFunction(() => Boolean(window.__BIZARRO_MELEE__), { timeout: 10000 });
      return { ctx, page };
    };

    const hostPeer = await openOnlinePeer('host');
    const guestPeer = await openOnlinePeer('guest');
    const pumpP2P = async () => {
      await Promise.all([['host', hostPeer], ['guest', guestPeer]].map(async ([role, peer]) => {
        const ch0 = p2pQueues[role][0].splice(0);
        const ch1 = p2pQueues[role][1].splice(0);
        if (ch0.length || ch1.length) {
          await peer.page.evaluate((batch) => window.__pushMockInboxBatch(batch), { 0: ch0, 1: ch1 });
        }
      }));
    };
    const joinPayload = {
      lobbyId: 'lobby-e2e',
      hostId: 'user-host',
      users: [
        { userId: 'user-host', username: 'HostPlayer', isHost: true },
        { userId: 'user-guest', username: 'GuestPlayer', isHost: false },
      ],
    };
    await hostPeer.page.evaluate((d) => {
      window.__BIZARRO_MELEE__.openScreen('online');
      window.__emitMockDpad('LOBBY_JOINED', d);
      window.__emitMockDpad('P2P_CONNECTION_ESTABLISHED', { userId: 'user-guest', username: 'GuestPlayer' });
    }, joinPayload);
    await guestPeer.page.evaluate((d) => {
      window.__BIZARRO_MELEE__.openScreen('online');
      window.__emitMockDpad('LOBBY_JOINED', d);
      window.__emitMockDpad('P2P_CONNECTION_ESTABLISHED', { userId: 'user-host', username: 'HostPlayer' });
    }, joinPayload);
    await hostPeer.page.locator('#btn-online-launch').click();
    for (let i = 0; i < 45; i++) {
      await pumpP2P();
      await hostPeer.page.waitForTimeout(35);
      const hState = await hostPeer.page.evaluate(() => window.__BIZARRO_MELEE__.getState().screen);
      const gState = await guestPeer.page.evaluate(() => window.__BIZARRO_MELEE__.getState().screen);
      if (hState === 'match' && gState === 'match') break;
    }
    const onlineStart = {
      hostScreen: await hostPeer.page.evaluate(() => window.__BIZARRO_MELEE__.getState().screen),
      guestScreen: await guestPeer.page.evaluate(() => window.__BIZARRO_MELEE__.getState().screen),
      hostFrame0: await hostPeer.page.evaluate(() => window.__BIZARRO_MELEE__.getMatch()?.frame ?? -1),
      guestFrame0: await guestPeer.page.evaluate(() => window.__BIZARRO_MELEE__.getMatch()?.frame ?? -1),
    };
    assert.equal(onlineStart.hostScreen, 'match', 'Host must launch into online match via lobby');
    assert.equal(onlineStart.guestScreen, 'match', 'Guest must automatically poll P2P and launch into online match');
    for (let i = 0; i < 60; i++) {
      await pumpP2P();
      await hostPeer.page.waitForTimeout(25);
      const hf = await hostPeer.page.evaluate(() => window.__BIZARRO_MELEE__.getMatch()?.frame ?? -1);
      const gf = await guestPeer.page.evaluate(() => window.__BIZARRO_MELEE__.getMatch()?.frame ?? -1);
      if (hf > onlineStart.hostFrame0 + 12 && gf > onlineStart.guestFrame0 + 12) break;
    }
    const onlineProg = {
      hostFrame: await hostPeer.page.evaluate(() => window.__BIZARRO_MELEE__.getMatch()?.frame ?? -1),
      guestFrame: await guestPeer.page.evaluate(() => window.__BIZARRO_MELEE__.getMatch()?.frame ?? -1),
    };
    assert.ok(onlineProg.hostFrame > onlineStart.hostFrame0 + 10, `Online host must advance frames (${JSON.stringify(onlineProg)})`);
    assert.ok(onlineProg.guestFrame > onlineStart.guestFrame0 + 10, `Online guest must advance frames (${JSON.stringify(onlineProg)})`);

    // Verify Pause -> Controller & Combos submenu on Guest keeps Host advancing (zero remote freeze)
    await guestPeer.page.locator('#btn-hud-pause').click();
    await guestPeer.page.locator('#btn-pause-controller').click();
    const hostBeforeCtrl = await hostPeer.page.evaluate(() => window.__BIZARRO_MELEE__.getMatch()?.frame ?? 0);
    for (let i = 0; i < 45; i++) {
      await pumpP2P();
      await hostPeer.page.waitForTimeout(25);
      const hf = await hostPeer.page.evaluate(() => window.__BIZARRO_MELEE__.getMatch()?.frame ?? 0);
      if (hf > hostBeforeCtrl + 12) break;
    }
    const hostAfterCtrl = await hostPeer.page.evaluate(() => window.__BIZARRO_MELEE__.getMatch()?.frame ?? 0);
    assert.ok(hostAfterCtrl > hostBeforeCtrl + 10, `Opening Controller Config online must not stall remote peer (${hostBeforeCtrl} -> ${hostAfterCtrl})`);
    await guestPeer.page.locator('#btn-controller-back').click();
    await guestPeer.page.locator('#btn-pause-resume').click();

    // Verify Reconnect suspends then resumes cleanly AND restores #hud-mode-info label
    await hostPeer.page.evaluate(() => window.__emitMockDpad('P2P_PEER_RECONNECTING', { userId: 'user-guest' }));
    await hostPeer.page.waitForTimeout(100);
    const reconnectingLabel = await hostPeer.page.locator('#hud-mode-info').textContent();
    assert.ok(reconnectingLabel && reconnectingLabel.includes('RECONNECTING'), `Expected RECONNECTING pill, got "${reconnectingLabel}"`);
    await hostPeer.page.evaluate(() => window.__emitMockDpad('P2P_PEER_RECONNECTED', { userId: 'user-guest' }));
    for (let i = 0; i < 45; i++) {
      await pumpP2P();
      await hostPeer.page.waitForTimeout(25);
      const lbl = await hostPeer.page.locator('#hud-mode-info').textContent();
      if (lbl && lbl.includes('ONLINE LOCKSTEP')) break;
    }
    const restoredLabel = await hostPeer.page.locator('#hud-mode-info').textContent();
    assert.ok(restoredLabel && restoredLabel.includes('ONLINE LOCKSTEP'), `HUD mode pill must restore after reconnect, got "${restoredLabel}"`);

    // Verify disconnect aborts match cleanly (does NOT continue solo)
    await hostPeer.page.evaluate(() => {
      window.__emitMockDpad('P2P_PEER_DISCONNECTED', { userId: 'user-guest' });
    });
    await hostPeer.page.waitForTimeout(120);
    const afterDcScreen = await hostPeer.page.evaluate(() => window.__BIZARRO_MELEE__.getState().screen);
    const afterDcWinner = await hostPeer.page.locator('#results-winner').textContent();
    assert.equal(afterDcScreen, 'results', 'Disconnect must abort online match to Results No Contest');
    assert.ok(afterDcWinner && afterDcWinner.includes('DISCONNECTED'), `Expected disconnect notice, got "${afterDcWinner}"`);

    // Verify disconnect AFTER a match has already reached status === 'ended' (even while on Pause overlay
    // during post-KO GAME! banner) does NOT trap the player or steal the winner's victory, and hides Rematch.
    await guestPeer.page.locator('#btn-hud-pause').click();
    await guestPeer.page.evaluate(() => {
      const m = window.__BIZARRO_MELEE__.getMatch();
      m.status = 'ended';
      m.winnerPort = 1;
      m.endTimer = 8;
      window.__emitMockDpad('P2P_PEER_DISCONNECTED', { userId: 'user-host' });
    });
    await guestPeer.page.waitForTimeout(250);
    const postKoScreen = await guestPeer.page.evaluate(() => window.__BIZARRO_MELEE__.getState().screen);
    const postKoKicker = await guestPeer.page.locator('#results-kicker').textContent();
    const postKoWinner = await guestPeer.page.locator('#results-winner').textContent();
    const rematchHidden = await guestPeer.page.evaluate(() => Boolean(document.getElementById('btn-results-rematch')?.hidden));
    assert.equal(postKoScreen, 'results', 'Finished online match must still reach Results after late peer disconnect');
    assert.equal(rematchHidden, true, 'Online Rematch button must stay hidden when opponent disconnected');
    assert.ok(!postKoWinner?.includes('DISCONNECTED') && !postKoKicker?.includes('ENDED'),
      `Late disconnect after KO must not turn a completed win into No Contest (kicker="${postKoKicker}", winner="${postKoWinner}")`);
    await hostPeer.ctx.close();
    await guestPeer.ctx.close();
    console.log(`PASS: Live two-peer Playwright Online Lockstep E2E (lobby launch + sync + disconnect abort + post-KO win preservation) verified`);

    // F. Live 4-Controller Local Multiplayer Browser E2E (CSS auto-4P human + PAD 1-4 badges + simultaneous 4P combat + P3 pause + Controller Config multi-pad tabs)
    const mpCtx = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    await mpCtx.addInitScript(() => {
      const mkBtns = (pressed = {}) => Array.from({ length: 16 }, (_, i) => ({
        pressed: Boolean(pressed[i] && pressed[i] > 0.45),
        value: pressed[i] ?? 0,
      }));
      window.__mockGamepads = [
        { index: 0, connected: true, mapping: 'standard', id: 'Xbox Wireless Controller (STANDARD GAMEPAD)', axes: [0, 0, 0, 0], buttons: mkBtns() },
        { index: 2, connected: true, mapping: '', id: 'DualSense Wireless Controller (Vendor: 054c Product: 0ce6)', axes: [0, 0, 0, -1, -1, 0], buttons: mkBtns() },
        { index: 4, connected: true, mapping: 'standard', id: 'Pro Controller (Vendor: 057e Product: 2009)', axes: [0, 0, 0, 0], buttons: mkBtns() },
        { index: 6, connected: true, mapping: '', id: '8BitDo Ultimate 2 Wireless (Vendor: 2dc8 Product: 6012)', axes: [0, 0, 0, 0, -1, 0, -1, -1], buttons: mkBtns() },
      ];
      Object.defineProperty(Navigator.prototype, 'getGamepads', {
        configurable: true,
        value: () => {
          const arr = [null, null, null, null, null, null, null, null];
          for (const p of window.__mockGamepads || []) if (p) arr[p.index] = p;
          return arr;
        },
      });
    });
    const mpPage = await mpCtx.newPage();
    mpPage.on('pageerror', (e) => errors.push(`mp4 pageerror: ${e.message}`));
    mpPage.on('console', (msg) => { if (msg.type() === 'error') errors.push(`mp4 console.error: ${msg.text()}`); });
    await mpPage.goto(`${gameUrl}/index.html`);
    await mpPage.waitForFunction(() => Boolean(window.__BIZARRO_MELEE__), { timeout: 10000 });
    await mpPage.locator('#btn-vs-mode').click();
    await mpPage.waitForTimeout(200);
    const css4p = await mpPage.evaluate(() => ({
      playerCount: document.getElementById('sel-player-count')?.value,
      portCards: Array.from(document.querySelectorAll('#css-ports .port-card')).map((el) => ({
        port: Number(el.dataset.port),
        tag: el.querySelector('.port-tag')?.textContent || '',
        padBadge: el.querySelector('.port-pad-badge')?.textContent || '',
      })),
      hintText: document.getElementById('pad-hint-bar')?.textContent || '',
    }));
    assert.equal(css4p.playerCount, '4', `VS Mode CSS should auto-expand to 4P with 4 controllers connected: ${JSON.stringify(css4p)}`);
    assert.equal(css4p.portCards.length, 4, 'Expected 4 port cards in CSS');
    assert.deepEqual(css4p.portCards.map((c) => c.tag), ['P1', 'P2', 'P3', 'P4'], `All 4 ports should auto-enable as Human: ${JSON.stringify(css4p)}`);
    assert.deepEqual(css4p.portCards.map((c) => c.padBadge), ['PAD 1', 'PAD 2', 'PAD 3', 'PAD 4'], `Expected PAD 1..4 badges: ${JSON.stringify(css4p)}`);
    assert.ok(css4p.hintText.includes('4 Pads'), `Hint bar should show 4 Pads, got "${css4p.hintText}"`);

    // Simultaneous independent 4-controller CSS selection (NO manual port switching!):
    // Each pad moves its own P1-P4 cursor token at the same time, locks in with Confirm, Pad 2 cancels & re-picks, Pad 3 cycles costume, then Start -> Stage Select!
    const cssTokensInit = await mpPage.evaluate(() =>
      Array.from(document.querySelectorAll('#css-grid .cursor-token')).map((el) => el.textContent).sort()
    );
    assert.deepEqual(cssTokensInit, ['P1', 'P2', 'P3', 'P4'], `All 4 independent CSS cursor tokens must render: ${JSON.stringify(cssTokensInit)}`);
    const beforePickIds = await mpPage.evaluate(() =>
      Array.from(document.querySelectorAll('#css-ports .port-card .port-fighter')).map((el) => el.textContent)
    );
    // Simultaneously move all 4 controllers' sticks in different directions
    await mpPage.evaluate(() => {
      window.__mockGamepads[0].axes[0] = 0.95;  // P1 right
      window.__mockGamepads[1].axes[1] = 0.95;  // P2 down
      window.__mockGamepads[2].axes[0] = 0.95;  // P3 right
      window.__mockGamepads[3].axes[0] = -0.95; // P4 left
    });
    await mpPage.waitForFunction((before) => {
      const cur = Array.from(document.querySelectorAll('#css-ports .port-card .port-fighter')).map((el) => el.textContent);
      return cur.length === 4 && cur.every((name, i) => name !== before[i]);
    }, beforePickIds, { timeout: 3000 }).catch(() => {});
    await mpPage.evaluate(() => {
      for (const p of window.__mockGamepads) { p.axes[0] = 0; p.axes[1] = 0; }
    });
    await mpPage.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    const afterPickIds = await mpPage.evaluate(() =>
      Array.from(document.querySelectorAll('#css-ports .port-card .port-fighter')).map((el) => el.textContent)
    );
    for (let i = 0; i < 4; i++) {
      assert.notEqual(afterPickIds[i], beforePickIds[i], `Pad ${i + 1} independent CSS stick move should change P${i + 1} fighter (${beforePickIds[i]} -> ${afterPickIds[i]})`);
    }
    // All 4 controllers lock in simultaneously (Xbox A=0, DualSense HID Cross=1, Switch Pro A=1, 8BitDo HID A=0)
    await mpPage.evaluate(() => {
      window.__mockGamepads[0].buttons[0] = { pressed: true, value: 1 };
      window.__mockGamepads[1].buttons[1] = { pressed: true, value: 1 };
      window.__mockGamepads[2].buttons[1] = { pressed: true, value: 1 };
      window.__mockGamepads[3].buttons[0] = { pressed: true, value: 1 };
    });
    await mpPage.waitForFunction(() => document.querySelectorAll('#css-ports .port-card.locked').length === 4, null, { timeout: 3000 }).catch(() => {});
    await mpPage.evaluate(() => {
      window.__mockGamepads[0].buttons[0] = { pressed: false, value: 0 };
      window.__mockGamepads[1].buttons[1] = { pressed: false, value: 0 };
      window.__mockGamepads[2].buttons[1] = { pressed: false, value: 0 };
      window.__mockGamepads[3].buttons[0] = { pressed: false, value: 0 };
    });
    await mpPage.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    const lockedState = await mpPage.evaluate(() => ({
      lockedCount: document.querySelectorAll('#css-ports .port-card.locked').length,
      readyVisible: !document.getElementById('css-ready-banner')?.hidden,
      screen: window.__BIZARRO_MELEE__.getState().screen,
    }));
    assert.equal(lockedState.lockedCount, 4, `All 4 port cards should lock in independently: ${JSON.stringify(lockedState)}`);
    assert.equal(lockedState.readyVisible, true, 'READY TO FIGHT banner must appear once all 4 controllers lock in');
    assert.equal(lockedState.screen, 'css', 'Locking in stays on CSS until Start is pressed');
    // Pad 2 presses Cancel (DualSense HID Circle = button 2) -> ONLY P2 unlocks, stays on CSS!
    await mpPage.evaluate(() => { window.__mockGamepads[1].buttons[2] = { pressed: true, value: 1 }; });
    await mpPage.waitForFunction(() => document.querySelectorAll('#css-ports .port-card.locked').length === 3, null, { timeout: 3000 }).catch(() => {});
    await mpPage.evaluate(() => { window.__mockGamepads[1].buttons[2] = { pressed: false, value: 0 }; });
    await mpPage.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    const afterP2Cancel = await mpPage.evaluate(() => ({
      lockedPorts: Array.from(document.querySelectorAll('#css-ports .port-card.locked')).map((el) => Number(el.dataset.port)),
      readyVisible: !document.getElementById('css-ready-banner')?.hidden,
      screen: window.__BIZARRO_MELEE__.getState().screen,
    }));
    assert.deepEqual(afterP2Cancel.lockedPorts, [0, 2, 3], `Pad 2 cancel must unlock only P2: ${JSON.stringify(afterP2Cancel)}`);
    assert.equal(afterP2Cancel.readyVisible, false, 'READY banner hides when P2 unlocks');
    assert.equal(afterP2Cancel.screen, 'css', 'Pad 2 cancel must NOT exit CSS to Title');
    // Pad 2 re-locks, then Pad 1 presses Start (button 9) -> advances directly to Stage Select
    await mpPage.evaluate(() => { window.__mockGamepads[1].buttons[1] = { pressed: true, value: 1 }; });
    await mpPage.waitForFunction(() => document.querySelectorAll('#css-ports .port-card.locked').length === 4, null, { timeout: 3000 }).catch(() => {});
    await mpPage.evaluate(() => {
      window.__mockGamepads[1].buttons[1] = { pressed: false, value: 0 };
      window.__mockGamepads[0].buttons[9] = { pressed: true, value: 1 };
    });
    await mpPage.waitForFunction(() => window.__BIZARRO_MELEE__.getState().screen === 'stage', null, { timeout: 3000 }).catch(() => {});
    await mpPage.evaluate(() => { window.__mockGamepads[0].buttons[9] = { pressed: false, value: 0 }; });
    const stageAfterStart = await mpPage.evaluate(() => window.__BIZARRO_MELEE__.getState().screen);
    assert.equal(stageAfterStart, 'stage', `Pressing Start with all 4 pads ready must advance to Stage Select, got "${stageAfterStart}"`);
    // Returning from Stage Select to CSS must preserve all 4 players' chosen fighters while unlocking tokens
    await mpPage.locator('#btn-stage-back').click();
    await mpPage.waitForFunction(() => window.__BIZARRO_MELEE__.getState().screen === 'css', null, { timeout: 3000 }).catch(() => {});
    const backCssPicks = await mpPage.evaluate(() => ({
      screen: window.__BIZARRO_MELEE__.getState().screen,
      names: Array.from(document.querySelectorAll('#css-ports .port-card .port-fighter')).map((el) => el.textContent),
      lockedCount: document.querySelectorAll('#css-ports .port-card.locked').length,
    }));
    assert.equal(backCssPicks.screen, 'css', 'Stage Select Back must return to CSS');
    assert.deepEqual(backCssPicks.names, afterPickIds, `Stage Select Back must preserve all 4 players' chosen fighters: ${JSON.stringify(backCssPicks)}`);
    assert.equal(backCssPicks.lockedCount, 0, 'Stage Select Back should unlock tokens for quick adjustments');

    // Launch 4P match on Final Obligation and drive all 4 heterogeneous controllers simultaneously
    await mpPage.evaluate(() => {
      window.__BIZARRO_MELEE__.startMode('vs-stock', 'final-obligation');
      const m = window.__BIZARRO_MELEE__.getMatch();
      m.status = 'playing';
      m.introTimer = 0;
    });
    const before4p = await mpPage.evaluate(() => window.__BIZARRO_MELEE__.getMatch().fighters.map((f) => ({
      port: f.port, isCpu: f.isCpu, x: f.x, y: f.y,
    })));
    assert.ok(before4p.every((f) => !f.isCpu), `All 4 fighters in 4P match must be Human: ${JSON.stringify(before4p)}`);
    await mpPage.evaluate(() => {
      // P1 right, P2 left, P3 right, P4 left simultaneously across 4 different hardware layouts
      window.__mockGamepads[0].axes[0] = 0.95;
      window.__mockGamepads[1].axes[0] = -0.95;
      window.__mockGamepads[2].axes[0] = 0.95;
      window.__mockGamepads[3].axes[0] = -0.95;
    });
    await mpPage.waitForFunction((b) => {
      const f = window.__BIZARRO_MELEE__.getMatch()?.fighters;
      return f && f[0].x > b[0].x + 25 && f[1].x < b[1].x - 25 && f[2].x > b[2].x + 25 && f[3].x < b[3].x - 25;
    }, before4p, { timeout: 5000 }).catch(() => {});
    const after4p = await mpPage.evaluate(() => window.__BIZARRO_MELEE__.getMatch().fighters.map((f) => ({
      port: f.port, x: f.x, y: f.y,
    })));
    assert.ok(after4p[0].x > before4p[0].x + 25, `P1 (Xbox) must move right (${before4p[0].x} -> ${after4p[0].x})`);
    assert.ok(after4p[1].x < before4p[1].x - 25, `P2 (DualSense HID) must move left (${before4p[1].x} -> ${after4p[1].x})`);
    assert.ok(after4p[2].x > before4p[2].x + 25, `P3 (Switch Pro) must move right (${before4p[2].x} -> ${after4p[2].x})`);
    assert.ok(after4p[3].x < before4p[3].x - 25, `P4 (8BitDo HID) must move left (${before4p[3].x} -> ${after4p[3].x})`);

    // P3 presses Start (button 9 on Switch Pro) -> pauses match and attributes pause readout to P3
    await mpPage.evaluate(() => {
      for (const p of window.__mockGamepads) p.axes[0] = 0;
      window.__mockGamepads[2].buttons[9] = { pressed: true, value: 1 };
    });
    await mpPage.waitForFunction(() => window.__BIZARRO_MELEE__.getState().screen === 'pause', null, { timeout: 3000 }).catch(() => {});
    const pause4p = await mpPage.evaluate(() => ({
      screen: window.__BIZARRO_MELEE__.getState().screen,
      readout: document.getElementById('pause-tech-readout')?.textContent || '',
    }));
    assert.equal(pause4p.screen, 'pause', 'P3 Start must pause 4P local match');
    assert.ok(pause4p.readout.startsWith('P3 '), `Pause readout should credit P3, got "${pause4p.readout}"`);

    // Open Controller Config from Pause -> verify all 4 pad tabs render & switch cleanly
    await mpPage.evaluate(() => { window.__mockGamepads[2].buttons[9] = { pressed: false, value: 0 }; });
    await mpPage.locator('#btn-pause-controller').click();
    await mpPage.waitForTimeout(150);
    const ctrlTabs = await mpPage.evaluate(() => Array.from(document.querySelectorAll('#ctrl-pad-tabs .ctrl-pad-tab')).map((b) => b.textContent));
    assert.deepEqual(ctrlTabs, ['PAD 1', 'PAD 2', 'PAD 3', 'PAD 4'], `Controller Config must expose tabs for all 4 pads: ${JSON.stringify(ctrlTabs)}`);
    await mpPage.locator('#ctrl-pad-tabs .ctrl-pad-tab').nth(3).click();
    await mpPage.waitForTimeout(120);
    const pad4Badge = await mpPage.locator('#ctrl-pad-badge').textContent();
    assert.ok(pad4Badge && pad4Badge.includes('PAD 4/4') && pad4Badge.includes('8BitDo'), `Selecting PAD 4 tab must inspect 8BitDo controller, got "${pad4Badge}"`);
    await mpCtx.close();
    console.log('PASS: Live 4-Controller Playwright E2E (auto-4P CSS + PAD 1-4 + simultaneous mixed-hardware 4P movement + P3 pause + 4-pad tester) verified');

    // B10. Live web QA regressions: manifest/favicon/support/privacy links packaged & reachable,
    //      all 7 touch buttons pass WCAG AA (>= 4.5:1) on both dark and bright arenas, and
    //      mobile touch menu/modal buttons meet >= 44px height without clipping on 390x844.
    {
      for (const rel of ['favicon.ico', 'manifest.webmanifest', 'support.html', 'privacy.html', 'terms.html']) {
        assert.ok(fs.existsSync(path.join(extractDir, rel)), `dpad ZIP missing ${rel}`);
      }
      const manifestJson = JSON.parse(fs.readFileSync(path.join(extractDir, 'manifest.webmanifest'), 'utf8'));
      assert.equal(manifestJson.name, 'Bizarro Melee');
      assert.ok(Array.isArray(manifestJson.icons) && manifestJson.icons.length > 0, 'manifest.webmanifest must list icon(s)');

      const qaMob = await openFrame({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
      const titleMeta = await qaMob.frame.evaluate(() => {
        const iconIco = document.querySelector('link[rel="icon"][href="favicon.ico"]');
        const iconSvg = document.querySelector('link[rel="icon"][type="image/svg+xml"]');
        const manifest = document.querySelector('link[rel="manifest"][href="manifest.webmanifest"]');
        const legal = [...document.querySelectorAll('.title-legal-links a')].map((a) => ({
          href: a.getAttribute('href'),
          h: Math.round(a.getBoundingClientRect().height),
          bottom: Math.round(a.getBoundingClientRect().bottom),
        }));
        const titleBtns = [...document.querySelectorAll('#screen-title .title-actions button, #screen-title .title-footer-actions button')].map((b) => ({
          id: b.id,
          h: Math.round(b.getBoundingClientRect().height),
        }));
        return {
          hasIconIco: Boolean(iconIco),
          hasIconSvg: Boolean(iconSvg),
          hasManifest: Boolean(manifest),
          legal,
          smallTitleBtns: titleBtns.filter((b) => b.h < 44),
        };
      });
      assert.ok(titleMeta.hasIconIco && titleMeta.hasIconSvg && titleMeta.hasManifest,
        `Missing head icon/manifest links: ${JSON.stringify(titleMeta)}`);
      assert.deepEqual(titleMeta.legal.map((l) => l.href), ['./support.html', './privacy.html', './terms.html'],
        `Title screen must link to support.html, privacy.html, and terms.html: ${JSON.stringify(titleMeta.legal)}`);
      assert.ok(titleMeta.legal.every((l) => l.h >= 44 && l.bottom <= 844),
        `Title legal links must be >= 44px and unclipped on 390x844: ${JSON.stringify(titleMeta.legal)}`);
      assert.deepEqual(titleMeta.smallTitleBtns, [],
        `Title buttons under 44px on touch: ${JSON.stringify(titleMeta.smallTitleBtns)}`);

      // Settings modal also links to Support & Privacy and keeps >= 44px Back button
      await qaMob.frame.click('#btn-settings-open');
      await qaMob.page.waitForTimeout(120);
      const settingsCheck = await qaMob.frame.evaluate(() => ({
        backH: Math.round(document.getElementById('btn-settings-back').getBoundingClientRect().height),
        links: [...document.querySelectorAll('#screen-settings .modal-legal-links a')].map((a) => ({
          href: a.getAttribute('href'),
          h: Math.round(a.getBoundingClientRect().height),
        })),
      }));
      assert.ok(settingsCheck.backH >= 44, `Settings Back under 44px: ${settingsCheck.backH}`);
      assert.deepEqual(settingsCheck.links.map((l) => l.href), ['./support.html', './privacy.html', './terms.html']);
      assert.ok(settingsCheck.links.every((l) => l.h >= 44), `Settings legal links under 44px: ${JSON.stringify(settingsCheck.links)}`);
      await qaMob.frame.click('#btn-settings-back');

      // Touch button WCAG AA contrast (>= 4.5:1) over dark (#0d0a1f) and bright (#ffffff) backgrounds
      await qaMob.frame.evaluate(() => window.__BIZARRO_MELEE__.startMode('vs-stock', 'arguefield'));
      await qaMob.page.waitForTimeout(400);
      const touchContrasts = await qaMob.frame.evaluate(() => {
        const parse = (s) => {
          const m = s.match(/rgba?\(([^)]+)\)/);
          if (!m) return [0, 0, 0, 1];
          const p = m[1].split(/[,\s/]+/).filter(Boolean).map(Number);
          return [p[0], p[1], p[2], p.length >= 4 ? p[3] : 1];
        };
        const blend = (fg, bg) => [
          fg[0] * fg[3] + bg[0] * (1 - fg[3]),
          fg[1] * fg[3] + bg[1] * (1 - fg[3]),
          fg[2] * fg[3] + bg[2] * (1 - fg[3]),
        ];
        const lum = ([r, g, b]) => {
          const f = (c) => { const s = c / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
          return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
        };
        const ratio = (a, b) => {
          const l1 = lum(a), l2 = lum(b);
          return Math.round(((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)) * 100) / 100;
        };
        return [...document.querySelectorAll('#touch-controls .touch-btn')].map((el) => {
          const st = getComputedStyle(el);
          const fg = parse(st.color);
          const bg = parse(st.backgroundColor);
          return {
            key: el.dataset.touch,
            dark: ratio(fg, blend(bg, [13, 10, 31])),
            bright: ratio(fg, blend(bg, [255, 255, 255])),
          };
        });
      });
      for (const tc of touchContrasts) {
        assert.ok(tc.dark >= 4.5 && tc.bright >= 4.5,
          `Touch button "${tc.key}" failed WCAG AA contrast (<4.5:1): ${JSON.stringify(tc)}`);
      }

      // Pause modal buttons >= 44px on touch
      await qaMob.frame.click('#btn-hud-pause');
      await qaMob.page.waitForTimeout(120);
      const smallPause = await qaMob.frame.evaluate(() =>
        [...document.querySelectorAll('#screen-pause .pause-actions button')]
          .map((b) => ({ id: b.id, h: Math.round(b.getBoundingClientRect().height) }))
          .filter((b) => b.h < 44));
      assert.deepEqual(smallPause, [], `Pause buttons under 44px on touch: ${JSON.stringify(smallPause)}`);

      await qaMob.ctx.close();
      const minDark = Math.min(...touchContrasts.map((c) => c.dark));
      const minBright = Math.min(...touchContrasts.map((c) => c.bright));
      console.log(`PASS: B10 live web QA regressions verified (favicon/manifest/support/privacy packaged & linked; 7/7 touch buttons >= ${Math.min(minDark, minBright)}:1 dark & bright; Title/Settings/Pause touch targets >= 44px)`);
    }

    // B11. Live production QA follow-up regressions:
    //      1) 320x568 portrait 2P 5-stock HUD keeps all stock pips inside .hud-card-meta even at 199%.
    //      2) 320x568 short-portrait 4P & Training intro #hud-vs-splash stays clear of top bar & #hud-fighters.
    //      3) Mobile CSS #btn-css-bio-toggle centers text inside its flex box, #btn-css-bio-close >= 44px on touch,
    //         and landscape phone .rules-bar allows horizontal touch panning (touch-action: pan-x).
    //      4) Controller Config .setting-row select uses dark-themed styling (>= 4.5:1) and clears its label's
    //         focus ring on narrow mobile (320x568).
    {
      // 1 & 2 & 4 on 320x568 portrait touch
      const p320 = await openFrame({ viewport: { width: 320, height: 568 }, hasTouch: true, isMobile: true });

      // Controller Config selects: dark styling + focus clearance above select
      await p320.frame.click('#btn-controller-open');
      await p320.page.waitForTimeout(120);
      const ctrlSelects = await p320.frame.evaluate(() => {
        const parse = (s) => {
          const m = s.match(/rgba?\(([^)]+)\)/);
          if (!m) return [0, 0, 0];
          return m[1].split(/[,\s/]+/).filter(Boolean).slice(0, 3).map(Number);
        };
        const lum = ([r, g, b]) => {
          const f = (c) => { const s = c / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
          return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
        };
        const ratio = (a, b) => {
          const l1 = lum(a), l2 = lum(b);
          return Math.round(((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)) * 100) / 100;
        };
        return ['#sel-pad-profile', '#sel-cstick-mode'].map((sel) => {
          const el = document.querySelector(sel);
          const row = el.closest('.setting-row');
          const lbl = row.querySelector('span');
          const st = getComputedStyle(el);
          const bg = parse(st.backgroundColor);
          const fg = parse(st.color);
          return {
            id: el.id,
            bg: st.backgroundColor,
            bgLum: Math.round(lum(bg) * 1000) / 1000,
            contrast: ratio(fg, bg),
            gapPx: Math.round(el.getBoundingClientRect().top - lbl.getBoundingClientRect().bottom),
            h: Math.round(el.getBoundingClientRect().height),
          };
        });
      });
      for (const s of ctrlSelects) {
        assert.ok(s.bgLum < 0.08, `Controller select ${s.id} must use dark background, got ${JSON.stringify(s)}`);
        assert.ok(s.contrast >= 4.5, `Controller select ${s.id} contrast < 4.5:1: ${JSON.stringify(s)}`);
        assert.ok(s.gapPx >= 6, `Controller select ${s.id} focus ring collides with label (gap=${s.gapPx}px)`);
        assert.ok(s.h >= 44, `Controller select ${s.id} touch height < 44px: ${s.h}`);
      }
      await p320.frame.click('#btn-controller-back');
      await p320.page.waitForTimeout(80);

      // 2P 5-stock match at 999% on 320x568: zero clipped stock pips
      await p320.frame.click('#btn-vs-mode');
      await p320.frame.waitForSelector('#sel-stocks', { state: 'visible', timeout: 5000 });
      await p320.frame.selectOption('#sel-stocks', '5');
      await p320.frame.selectOption('#sel-player-count', '2');
      await p320.frame.evaluate(() => window.__BIZARRO_MELEE__.startMode('vs-stock', 'arguefield'));
      await p320.frame.waitForFunction(() => window.__BIZARRO_MELEE__.getMatch()?.fighters?.length === 2, { timeout: 5000 });
      await p320.frame.evaluate(() => {
        const m = window.__BIZARRO_MELEE__.getMatch();
        if (m) {
          m.status = 'intro';
          m.introTimer = 90;
          for (const f of m.fighters) { f.percent = 999; f.stocks = 5; }
        }
      });
      await p320.frame.waitForFunction(() => {
        const cards = [...document.querySelectorAll('#hud-fighters .hud-card')];
        return cards.length === 2 && cards.every((c) =>
          c.querySelector('.hud-pct')?.textContent?.trim() === '999%'
          && c.querySelectorAll('.stock-pip:not([hidden])').length === 5);
      }, { timeout: 5000 });
      const pips320 = await p320.frame.evaluate(() => [...document.querySelectorAll('#hud-fighters .hud-card')].map((card, idx) => {
        const metaR = card.querySelector('.hud-card-meta').getBoundingClientRect();
        const pips = [...card.querySelectorAll('.stock-pip:not([hidden])')].map((p) => p.getBoundingClientRect());
        const clipped = pips.filter((r) => r.width <= 0 || r.right > metaR.right + 0.5 || r.left < metaR.left - 0.5).length;
        return { idx, count: pips.length, clipped, pct: card.querySelector('.hud-pct')?.textContent?.trim() };
      }));
      assert.equal(pips320.length, 2, `Expected 2 HUD cards on 320x568 2P: ${JSON.stringify(pips320)}`);
      for (const c of pips320) {
        assert.equal(c.count, 5, `Expected 5 stock pips on card ${c.idx}: ${JSON.stringify(c)}`);
        assert.equal(c.pct, '999%', `Expected 999% on card ${c.idx}: ${JSON.stringify(c)}`);
        assert.equal(c.clipped, 0, `Stock pips clipped on 320x568 2P card ${c.idx} at ${c.pct}: ${JSON.stringify(c)}`);
      }

      // 4P VS splash on 320x568 portrait clears .hud-top and #hud-fighters, and all 4 cards fit 5 stock pips at 999%
      await p320.frame.evaluate(() => window.__BIZARRO_MELEE__.openScreen('css'));
      await p320.frame.waitForSelector('#sel-player-count', { state: 'visible', timeout: 5000 });
      await p320.frame.selectOption('#sel-stocks', '5');
      await p320.frame.selectOption('#sel-player-count', '4');
      await p320.frame.evaluate(() => window.__BIZARRO_MELEE__.startMode('vs-stock', 'arguefield'));
      await p320.frame.waitForFunction(() => window.__BIZARRO_MELEE__.getMatch()?.fighters?.length === 4, { timeout: 5000 });
      await p320.frame.evaluate(() => {
        const m = window.__BIZARRO_MELEE__.getMatch();
        if (m) {
          m.status = 'intro';
          m.introTimer = 90;
          for (const f of m.fighters) { f.percent = 999; f.stocks = 5; }
        }
      });
      await p320.frame.waitForFunction(() => {
        const sp = document.getElementById('hud-vs-splash');
        const cards = [...document.querySelectorAll('#hud-fighters .hud-card')];
        return sp && !sp.hidden && sp.getBoundingClientRect().height > 0
          && cards.length === 4 && cards.every((c) =>
            c.querySelector('.hud-pct')?.textContent?.trim() === '999%'
            && c.querySelectorAll('.stock-pip:not([hidden])').length === 5);
      }, { timeout: 5000 });
      const vs4p320 = await p320.frame.evaluate(() => {
        const sp = document.getElementById('hud-vs-splash').getBoundingClientRect();
        const top = document.querySelector('.hud-top').getBoundingClientRect();
        const fighters = document.getElementById('hud-fighters').getBoundingClientRect();
        const cards = [...document.querySelectorAll('#hud-fighters .hud-card')].map((card, idx) => {
          const metaR = card.querySelector('.hud-card-meta').getBoundingClientRect();
          const pips = [...card.querySelectorAll('.stock-pip:not([hidden])')].map((p) => p.getBoundingClientRect());
          const clipped = pips.filter((r) => r.width <= 0 || r.right > metaR.right + 0.5 || r.left < metaR.left - 0.5).length;
          return { idx, count: pips.length, clipped, pct: card.querySelector('.hud-pct')?.textContent?.trim() };
        });
        return { spT: Math.round(sp.top), spB: Math.round(sp.bottom), topB: Math.round(top.bottom), fightersT: Math.round(fighters.top), cards };
      });
      assert.equal(vs4p320.cards.length, 4, `Expected 4 HUD cards on 320x568 4P: ${JSON.stringify(vs4p320)}`);
      for (const c of vs4p320.cards) {
        assert.equal(c.count, 5, `Expected 5 stock pips on 4P card ${c.idx}: ${JSON.stringify(c)}`);
        assert.equal(c.pct, '999%', `Expected 999% on 4P card ${c.idx}: ${JSON.stringify(c)}`);
        assert.equal(c.clipped, 0, `Stock pips clipped on 320x568 4P card ${c.idx} at ${c.pct}: ${JSON.stringify(c)}`);
      }
      assert.ok(vs4p320.spT >= vs4p320.topB - 1 && vs4p320.spB <= vs4p320.fightersT + 1,
        `320x568 4P VS splash overlapped HUD: ${JSON.stringify(vs4p320)}`);

      // Training Lab VS splash on 320x568 portrait clears visible #hud-training-bar and #hud-fighters
      await p320.frame.evaluate(() => window.__BIZARRO_MELEE__.startMode('training', 'arguefield'));
      await p320.frame.waitForFunction(() => window.__BIZARRO_MELEE__.getMatch()?.mode === 'training', { timeout: 5000 });
      await p320.frame.evaluate(() => {
        const m = window.__BIZARRO_MELEE__.getMatch();
        if (m) { m.status = 'intro'; m.introTimer = 90; }
      });
      await p320.frame.waitForFunction(() => {
        const sp = document.getElementById('hud-vs-splash');
        const bar = document.getElementById('hud-training-bar');
        return sp && !sp.hidden && sp.getBoundingClientRect().height > 0
          && bar && !bar.hidden && bar.getBoundingClientRect().height > 0;
      }, { timeout: 5000 });
      const vsTrain320 = await p320.frame.evaluate(() => {
        const sp = document.getElementById('hud-vs-splash').getBoundingClientRect();
        const barEl = document.getElementById('hud-training-bar');
        const bar = barEl.getBoundingClientRect();
        const fighters = document.getElementById('hud-fighters').getBoundingClientRect();
        return {
          barVisible: !barEl.hidden && bar.height > 0,
          barH: Math.round(bar.height),
          spT: Math.round(sp.top),
          spB: Math.round(sp.bottom),
          barB: Math.round(bar.bottom),
          fightersT: Math.round(fighters.top),
        };
      });
      assert.ok(vsTrain320.barVisible, `Training bar must be visible on 320x568 Training check: ${JSON.stringify(vsTrain320)}`);
      assert.ok(vsTrain320.spT >= vsTrain320.barB - 1 && vsTrain320.spB <= vsTrain320.fightersT + 1,
        `320x568 Training VS splash overlapped HUD: ${JSON.stringify(vsTrain320)}`);

      // Home-Run Derby VS splash on 320x568 portrait at 200% text scaling with Slush Shovelers clears #hud-homerun & #hud-fighters
      await p320.frame.evaluate(() => {
        document.documentElement.style.fontSize = '200%';
        window.__BIZARRO_MELEE__.openScreen('title');
      });
      await p320.page.waitForTimeout(80);
      await p320.frame.click('#btn-homerun');
      await p320.page.waitForTimeout(100);
      await p320.frame.locator('#css-grid button[data-id="slush-shovelers"], #css-grid .css-tile:has-text("Slush")').first().click();
      await p320.page.waitForTimeout(80);
      await p320.frame.click('#btn-css-start');
      await p320.frame.waitForFunction(() => window.__BIZARRO_MELEE__.getMatch()?.mode === 'homerun', { timeout: 5000 });
      await p320.frame.evaluate(() => {
        const m = window.__BIZARRO_MELEE__.getMatch();
        if (m) { m.status = 'intro'; m.introTimer = 90; }
      });
      await p320.frame.waitForFunction(() => {
        const sp = document.getElementById('hud-vs-splash');
        const hr = document.getElementById('hud-homerun');
        return sp && !sp.hidden && sp.getBoundingClientRect().height > 0
          && hr && !hr.hidden && hr.getBoundingClientRect().height > 0;
      }, { timeout: 5000 });
      const vsHr320 = await p320.frame.evaluate(() => {
        const sp = document.getElementById('hud-vs-splash').getBoundingClientRect();
        const hrEl = document.getElementById('hud-homerun');
        const hr = hrEl.getBoundingClientRect();
        const fighters = document.getElementById('hud-fighters').getBoundingClientRect();
        return {
          hrVisible: !hrEl.hidden && hr.height > 0,
          spT: Math.round(sp.top),
          spB: Math.round(sp.bottom),
          hrB: Math.round(hr.bottom),
          fightersT: Math.round(fighters.top),
        };
      });
      assert.ok(vsHr320.hrVisible, `Home-Run meter must be visible on 320x568 check: ${JSON.stringify(vsHr320)}`);
      assert.ok(vsHr320.spT >= vsHr320.hrB - 1 && vsHr320.spB <= vsHr320.fightersT + 1,
        `320x568 200%-text Home-Run VS splash overlapped meter or HUD: ${JSON.stringify(vsHr320)}`);
      await p320.ctx.close();

      // 3. CSS Bio toggle alignment, Close button >= 44px, and landscape rules-bar pan-x
      const cssMob = await openFrame({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
      await cssMob.frame.click('#btn-vs-mode');
      await cssMob.page.waitForTimeout(120);
      const bioToggleStyle = await cssMob.frame.evaluate(() => {
        const el = document.getElementById('btn-css-bio-toggle');
        const st = getComputedStyle(el);
        return { display: st.display, alignItems: st.alignItems, justifyContent: st.justifyContent, h: Math.round(el.getBoundingClientRect().height) };
      });
      assert.equal(bioToggleStyle.alignItems, 'center', `#btn-css-bio-toggle must center vertically: ${JSON.stringify(bioToggleStyle)}`);
      assert.equal(bioToggleStyle.justifyContent, 'center', `#btn-css-bio-toggle must center horizontally: ${JSON.stringify(bioToggleStyle)}`);
      assert.ok(bioToggleStyle.h >= 44, `#btn-css-bio-toggle height < 44px: ${JSON.stringify(bioToggleStyle)}`);
      await cssMob.frame.click('#btn-css-bio-toggle');
      await cssMob.page.waitForTimeout(100);
      const bioCloseStyle = await cssMob.frame.evaluate(() => {
        const el = document.getElementById('btn-css-bio-close');
        const st = getComputedStyle(el);
        return { alignItems: st.alignItems, justifyContent: st.justifyContent, h: Math.round(el.getBoundingClientRect().height) };
      });
      assert.equal(bioCloseStyle.alignItems, 'center', `#btn-css-bio-close must center vertically: ${JSON.stringify(bioCloseStyle)}`);
      assert.equal(bioCloseStyle.justifyContent, 'center', `#btn-css-bio-close must center horizontally: ${JSON.stringify(bioCloseStyle)}`);
      assert.ok(bioCloseStyle.h >= 44, `#btn-css-bio-close touch height < 44px: ${JSON.stringify(bioCloseStyle)}`);
      const bioCloseH = bioCloseStyle.h;
      await cssMob.ctx.close();

      const cssLand = await openFrame({ viewport: { width: 844, height: 390 }, hasTouch: true, isMobile: true });
      await cssLand.frame.click('#btn-vs-mode');
      await cssLand.page.waitForTimeout(120);
      const landRulesPan = await cssLand.frame.evaluate(() => getComputedStyle(document.getElementById('css-rules-bar')).touchAction);
      assert.equal(landRulesPan, 'pan-x', `Landscape phone #css-rules-bar must support touch-action: pan-x, got "${landRulesPan}"`);
      await cssLand.ctx.close();

      console.log(`PASS: B11 live QA regressions verified (320x568 2P/4P 5-stock 999% 0 clipped pips; 4P/Training/Home-Run-200% VS splash clear; Bio toggle centered & Close ${bioCloseH}px; Controller dark selects >= ${Math.min(...ctrlSelects.map((s) => s.contrast))}:1 & focus clear)`);
    }

    // B12. Live QA WCAG 2.1 AA & touch-target regressions:
    //      1) <main id="game-main"> landmark wraps both canvases and #ui-layer.
    //      2) Every visible .touch-btn accessible name contains its visible text as whole token(s) (SC 2.5.3 Label in Name).
    //      3) Scrollable non-interactive regions (#css-bio-panel, #results-cards) support real Tab/Shift+Tab focus,
    //         ArrowDown scrolling with overflow, ignore Enter (no accidental Rematch/confirm), and keep focus with an idle gamepad.
    //      4) Mobile (390x844 touch) CSS rule chips/selects, port controls, Settings/Controller range sliders,
    //         and Training Pause controls (including hybrid fine-pointer touchscreen via data-touch-ui="1") meet >= 44px.
    {
      const a11yDesk = await openFrame({ viewport: { width: 1440, height: 900 } });
      // Define a real configurable mock 2-pad array so idle P1 never steals focus AND P2 stays responsive on CSS.
      await a11yDesk.frame.evaluate(() => {
        const makePad = (index, id) => ({
          id,
          index,
          connected: true,
          mapping: 'standard',
          axes: [0, 0, 0, 0],
          buttons: Array.from({ length: 17 }, () => ({ pressed: false, touched: false, value: 0 })),
          timestamp: performance.now(),
        });
        window.__b12Pads = [
          makePad(0, 'B12 Idle Pad 1 (STANDARD GAMEPAD)'),
          makePad(1, 'B12 Live Pad 2 (STANDARD GAMEPAD)'),
        ];
        Object.defineProperty(navigator, 'getGamepads', {
          configurable: true,
          value: () => window.__b12Pads,
        });
        for (const pad of window.__b12Pads) {
          const ev = new Event('gamepadconnected');
          Object.defineProperty(ev, 'gamepad', { value: pad });
          window.dispatchEvent(ev);
        }
      });
      await a11yDesk.frame.waitForFunction(() => {
        const bar = document.getElementById('pad-hint-bar');
        return Boolean(bar && !bar.hidden && bar.textContent.includes('2'));
      }, null, { timeout: 3000 });
      const padDiag = await a11yDesk.frame.evaluate(() => ({
        rawCount: Array.from(navigator.getGamepads()).filter(Boolean).length,
        hintText: document.getElementById('pad-hint-bar')?.textContent || '',
      }));
      assert.equal(padDiag.rawCount, 2, `B12 mock gamepads failed to register: ${JSON.stringify(padDiag)}`);

      const landmarkInfo = await a11yDesk.frame.evaluate(() => {
        const main = document.querySelector('main#game-main');
        return Boolean(
          main &&
          main.contains(document.getElementById('game-canvas-3d')) &&
          main.contains(document.getElementById('game-canvas')) &&
          main.contains(document.getElementById('ui-layer'))
        );
      });
      assert.equal(landmarkInfo, true, 'main#game-main must wrap both canvases and #ui-layer');

      // Test #css-bio-panel real Tab focus + ArrowDown scroll + Enter no-op + idle P1 retention + P2 Confirm lock at 200% text scaling.
      await a11yDesk.frame.addStyleTag({ content: 'html { font-size: 200% !important; }' });
      await a11yDesk.frame.click('#btn-vs-mode');
      await a11yDesk.page.waitForTimeout(200);
      // Tab from the last roster tile into #css-bio-panel (real keyboard Tab, not programmatic .focus()).
      await a11yDesk.frame.evaluate(() => {
        const tiles = document.querySelectorAll('#css-grid .css-tile');
        tiles[tiles.length - 1].focus();
      });
      await a11yDesk.page.keyboard.press('Tab');
      await a11yDesk.page.waitForTimeout(180);
      const bioBefore = await a11yDesk.frame.evaluate(() => {
        const el = document.getElementById('css-bio-panel');
        return { activeId: document.activeElement?.id, overflow: el.scrollHeight - el.clientHeight, scrollTop: el.scrollTop };
      });
      assert.equal(bioBefore.activeId, 'css-bio-panel', `Tab did not land on #css-bio-panel or idle gamepad stole focus: ${JSON.stringify(bioBefore)}`);
      assert.ok(bioBefore.overflow > 20, `Expected #css-bio-panel overflow at 200% text: ${JSON.stringify(bioBefore)}`);
      for (let i = 0; i < 4; i++) await a11yDesk.page.keyboard.press('ArrowDown');
      await a11yDesk.page.waitForTimeout(120);
      await a11yDesk.page.keyboard.press('Enter');
      await a11yDesk.page.waitForTimeout(150);
      const bioAfter = await a11yDesk.frame.evaluate(() => ({
        screen: window.__BIZARRO_MELEE__.getState().screen,
        activeId: document.activeElement?.id,
        scrollTop: document.getElementById('css-bio-panel').scrollTop,
      }));
      assert.equal(bioAfter.screen, 'css', `Enter on #css-bio-panel must keep CSS open: ${JSON.stringify(bioAfter)}`);
      assert.equal(bioAfter.activeId, 'css-bio-panel', `ArrowDown/Enter must keep focus on #css-bio-panel: ${JSON.stringify(bioAfter)}`);
      assert.ok(bioAfter.scrollTop > bioBefore.scrollTop, `ArrowDown must scroll #css-bio-panel: ${JSON.stringify(bioAfter)}`);

      // While desktop Bio holds focus, P2's gamepad Confirm must still lock P2's fighter without stealing P1's Bio focus.
      await a11yDesk.frame.evaluate(() => { window.__b12Pads[1].buttons[0] = { pressed: true, touched: true, value: 1 }; });
      await a11yDesk.page.waitForTimeout(150);
      await a11yDesk.frame.evaluate(() => { window.__b12Pads[1].buttons[0] = { pressed: false, touched: false, value: 0 }; });
      await a11yDesk.page.waitForTimeout(100);
      const p2LockState = await a11yDesk.frame.evaluate(() => ({
        p2Locked: Boolean(document.querySelector('#css-ports .port-card[data-port="1"]')?.classList.contains('locked')),
        activeId: document.activeElement?.id,
      }));
      assert.equal(p2LockState.p2Locked, true, `P2 gamepad Confirm must still lock P2 while desktop Bio is focused: ${JSON.stringify(p2LockState)}`);
      assert.equal(p2LockState.activeId, 'css-bio-panel', `P2 gamepad Confirm must not steal focus from desktop Bio: ${JSON.stringify(p2LockState)}`);

      // P1 D-pad Right from desktop Bio moves cursor to next fighter, returns focus to roster, and next A locks P1.
      await a11yDesk.frame.evaluate(() => { window.__b12Pads[0].buttons[15] = { pressed: true, touched: true, value: 1 }; });
      await a11yDesk.page.waitForTimeout(150);
      await a11yDesk.frame.evaluate(() => { window.__b12Pads[0].buttons[15] = { pressed: false, touched: false, value: 0 }; });
      await a11yDesk.page.waitForTimeout(80);
      await a11yDesk.frame.evaluate(() => { window.__b12Pads[0].buttons[0] = { pressed: true, touched: true, value: 1 }; });
      await a11yDesk.page.waitForTimeout(150);
      await a11yDesk.frame.evaluate(() => { window.__b12Pads[0].buttons[0] = { pressed: false, touched: false, value: 0 }; });
      await a11yDesk.page.waitForTimeout(80);
      const p1LockState = await a11yDesk.frame.evaluate(() => ({
        p1Locked: Boolean(document.querySelector('#css-ports .port-card[data-port="0"]')?.classList.contains('locked')),
        inGrid: Boolean(document.getElementById('css-grid')?.contains(document.activeElement)),
      }));
      assert.equal(p1LockState.inGrid, true, `P1 D-pad Right from desktop Bio must return focus to roster grid: ${JSON.stringify(p1LockState)}`);
      assert.equal(p1LockState.p1Locked, true, `P1 A press after moving off desktop Bio must lock P1 fighter: ${JSON.stringify(p1LockState)}`);

      // Compact Bio overlay: Shift+Tab from Close onto #css-bio-panel.bio-open holds focus against idle gamepad.
      await a11yDesk.page.setViewportSize({ width: 760, height: 600 });
      await a11yDesk.page.waitForTimeout(150);
      await a11yDesk.frame.click('#btn-css-bio-toggle');
      await a11yDesk.page.waitForTimeout(120);
      await a11yDesk.page.keyboard.press('Shift+Tab');
      await a11yDesk.page.waitForTimeout(180);
      const compactBioFocus = await a11yDesk.frame.evaluate(() => ({
        bioOpen: Boolean(document.getElementById('css-bio-panel')?.classList.contains('bio-open')),
        activeId: document.activeElement?.id,
      }));
      assert.equal(compactBioFocus.bioOpen, true, 'Compact Bio overlay should be open');
      assert.equal(compactBioFocus.activeId, 'css-bio-panel', `Idle gamepad bounced Shift+Tab out of compact Bio overlay: ${JSON.stringify(compactBioFocus)}`);
      await a11yDesk.frame.click('#btn-css-bio-close');
      await a11yDesk.page.waitForTimeout(100);

      // Test #results-cards Shift+Tab from Rematch -> real ArrowDown scroll -> Enter does NOT launch Rematch!
      // Use a 4P match at 720x450 (200% zoom) so #results-cards has genuine vertical overflow.
      await a11yDesk.page.setViewportSize({ width: 720, height: 450 });
      await a11yDesk.frame.evaluate(() => {
        window.__BIZARRO_MELEE__.setTeamBattle(false, 4);
        window.__BIZARRO_MELEE__.startMode('vs-stock', 'arguefield');
      });
      await a11yDesk.page.waitForTimeout(250);
      await a11yDesk.frame.evaluate(() => {
        const m = window.__BIZARRO_MELEE__.getMatch();
        m.status = 'ended';
        m.winnerPort = 0;
        window.__BIZARRO_MELEE__.showResults();
      });
      await a11yDesk.frame.waitForFunction(() => window.__BIZARRO_MELEE__.getState().screen === 'results' && window.__BIZARRO_MELEE__.getState().resultsLockMs === 0, null, { timeout: 5000 });
      await a11yDesk.frame.evaluate(() => { document.getElementById('btn-results-rematch').focus(); });
      await a11yDesk.page.keyboard.press('Shift+Tab');
      await a11yDesk.page.waitForTimeout(180);
      const resBefore = await a11yDesk.frame.evaluate(() => {
        const el = document.getElementById('results-cards');
        return { activeId: document.activeElement?.id, role: el.getAttribute('role'), overflow: el.scrollHeight - el.clientHeight, scrollTop: el.scrollTop };
      });
      assert.equal(resBefore.activeId, 'results-cards', `Shift+Tab from Rematch must focus #results-cards and hold against idle gamepad: ${JSON.stringify(resBefore)}`);
      assert.equal(resBefore.role, 'region', '#results-cards must declare role="region"');
      assert.ok(resBefore.overflow > 10, `Expected #results-cards overflow at 200% text: ${JSON.stringify(resBefore)}`);
      for (let i = 0; i < 4; i++) await a11yDesk.page.keyboard.press('ArrowDown');
      await a11yDesk.page.waitForTimeout(120);
      await a11yDesk.page.keyboard.press('Enter');
      await a11yDesk.page.waitForTimeout(180);
      const resAfter = await a11yDesk.frame.evaluate(() => ({
        screen: window.__BIZARRO_MELEE__.getState().screen,
        activeId: document.activeElement?.id,
        scrollTop: document.getElementById('results-cards').scrollTop,
      }));
      assert.equal(resAfter.screen, 'results', `Enter while #results-cards is focused must NOT launch Rematch: ${JSON.stringify(resAfter)}`);
      assert.equal(resAfter.activeId, 'results-cards', `ArrowDown/Enter must keep focus on #results-cards: ${JSON.stringify(resAfter)}`);
      assert.ok(resAfter.scrollTop > resBefore.scrollTop, `ArrowDown must scroll #results-cards: ${JSON.stringify(resAfter)}`);
      await a11yDesk.ctx.close();

      // Hybrid fine-pointer touchscreen check: Pause Training Lab via touch sets data-touch-ui="1" and >= 44px targets.
      const hybrid = await openFrame({ viewport: { width: 1280, height: 720 }, hasTouch: false, isMobile: false });
      await hybrid.frame.click('#btn-training');
      await hybrid.page.waitForTimeout(120);
      await hybrid.frame.click('#btn-css-start');
      await hybrid.page.waitForTimeout(120);
      await hybrid.frame.locator('#stage-grid button').first().click();
      await hybrid.frame.waitForSelector('#screen-hud:not([hidden])');
      await hybrid.page.waitForTimeout(200);
      await hybrid.frame.evaluate(() => {
        window.dispatchEvent(new Event('touchstart'));
        window.dispatchEvent(new PointerEvent('pointerdown', { pointerType: 'touch' }));
        document.getElementById('btn-hud-pause').click();
      });
      await hybrid.frame.waitForSelector('#screen-pause:not([hidden])');
      const hybridPause = await hybrid.frame.evaluate(() => ({
        touchUi: document.body.dataset.touchUi,
        touch: document.body.dataset.touch,
        targets: ['sel-pause-train-speed', 'sel-pause-train-cpu', 'sel-pause-train-di', 'sel-pause-train-item', 'btn-pause-train-spawn', 'btn-pause-train-reset'].map((id) => ({
          id,
          h: Math.round(document.getElementById(id).getBoundingClientRect().height),
        })),
      }));
      assert.equal(hybridPause.touchUi, '1', `Hybrid touch Pause must set data-touch-ui="1": ${JSON.stringify(hybridPause)}`);
      assert.equal(hybridPause.touch, '0', `Paused match must still hide in-match touch overlay: ${JSON.stringify(hybridPause)}`);
      assert.ok(hybridPause.targets.every((t) => t.h >= 44), `Hybrid touch Training Pause controls under 44px: ${JSON.stringify(hybridPause.targets)}`);
      await hybrid.ctx.close();

      // Mobile 390x844 touch checks: visible touch button SC 2.5.3 whole-token labels + >= 44px sliders, rule chips, port controls, Training Pause.
      const a11yMob = await openFrame({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
      await a11yMob.frame.click('#btn-settings-open');
      await a11yMob.page.waitForTimeout(100);
      const settingsSliders = await a11yMob.frame.evaluate(() =>
        ['inp-sfx-vol', 'inp-music-vol'].map((id) => ({ id, h: Math.round(document.getElementById(id).getBoundingClientRect().height) }))
      );
      assert.ok(settingsSliders.every((s) => s.h >= 44), `Settings range sliders under 44px on touch: ${JSON.stringify(settingsSliders)}`);
      await a11yMob.frame.click('#btn-settings-back');

      await a11yMob.frame.click('#btn-controller-open');
      await a11yMob.page.waitForTimeout(100);
      const deadzoneH = await a11yMob.frame.evaluate(() => Math.round(document.getElementById('inp-deadzone').getBoundingClientRect().height));
      assert.ok(deadzoneH >= 44, `Controller deadzone slider under 44px on touch: ${deadzoneH}`);
      await a11yMob.frame.click('#btn-controller-back');

      await a11yMob.frame.click('#btn-vs-mode');
      await a11yMob.page.waitForTimeout(150);
      const cssTouchTargets = await a11yMob.frame.evaluate(() => {
        const chips = Array.from(document.querySelectorAll('#css-rules-bar .rule-chip select')).map((el) => ({
          id: el.id,
          w: Math.round(el.getBoundingClientRect().width),
          h: Math.round(el.getBoundingClientRect().height),
        }));
        const ports = Array.from(document.querySelectorAll('#css-ports .port-controls button, #css-ports .port-controls select')).map((el) => ({
          text: (el.textContent || el.value || '').trim().slice(0, 12),
          h: Math.round(el.getBoundingClientRect().height),
        }));
        return { chips, ports };
      });
      assert.ok(cssTouchTargets.chips.length >= 6 && cssTouchTargets.chips.every((c) => c.w >= 44 && c.h >= 44),
        `CSS rule-chip selects under 44x44px on 390x844 touch: ${JSON.stringify(cssTouchTargets.chips)}`);
      assert.ok(cssTouchTargets.ports.length >= 4 && cssTouchTargets.ports.every((p) => p.h >= 44),
        `CSS port-controls under 44px on 390x844 touch: ${JSON.stringify(cssTouchTargets.ports)}`);
      await a11yMob.frame.click('#btn-css-back');

      await a11yMob.frame.click('#btn-training');
      await a11yMob.page.waitForTimeout(120);
      await a11yMob.frame.click('#btn-css-start');
      await a11yMob.page.waitForTimeout(120);
      await a11yMob.frame.locator('#stage-grid button').first().click();
      await a11yMob.frame.waitForSelector('#screen-hud:not([hidden])');
      await a11yMob.page.waitForTimeout(250);
      // Verify visible touch action buttons satisfy SC 2.5.3 Label in Name with strict word/token matching.
      const visibleTouchLabels = await a11yMob.frame.evaluate(() => {
        const tc = document.getElementById('touch-controls');
        const norm = (s) => (s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
        return {
          visible: Boolean(tc && !tc.hidden),
          buttons: Array.from(document.querySelectorAll('#touch-controls .touch-btn')).map((btn) => {
            const text = norm(btn.textContent);
            const label = norm(btn.getAttribute('aria-label'));
            const esc = text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const matches = Boolean(text && new RegExp(`(?:^|\\s)${esc}(?:\\s|$)`).test(label));
            const r = btn.getBoundingClientRect();
            return { text, label, matches, visible: r.width >= 44 && r.height >= 44 };
          }),
        };
      });
      assert.equal(visibleTouchLabels.visible, true, 'Touch controls must be visible during mobile touch match');
      assert.equal(visibleTouchLabels.buttons.length, 7, 'Expected 7 visible touch action buttons');
      assert.ok(visibleTouchLabels.buttons.every((b) => b.visible && b.matches),
        `Visible touch button failed SC 2.5.3 whole-token Label in Name or size check: ${JSON.stringify(visibleTouchLabels.buttons)}`);

      await a11yMob.frame.click('#btn-hud-pause');
      await a11yMob.frame.waitForSelector('#screen-pause:not([hidden])');
      const pauseTrainTargets = await a11yMob.frame.evaluate(() =>
        ['sel-pause-train-speed', 'sel-pause-train-cpu', 'sel-pause-train-di', 'sel-pause-train-item', 'btn-pause-train-spawn', 'btn-pause-train-reset'].map((id) => ({
          id,
          h: Math.round(document.getElementById(id).getBoundingClientRect().height),
        }))
      );
      assert.ok(pauseTrainTargets.every((t) => t.h >= 44),
        `Training Pause controls under 44px on 390x844 touch: ${JSON.stringify(pauseTrainTargets)}`);

      // B13. Live QA HUD top-right contrast & touch-pause stability:
      //      1) .hud-top-right buttons (Pause / Hitboxes / Reset Pos) float directly over bright 3D skies/halos
      //         and must maintain >= 4.5:1 WCAG AA contrast over both dark (#0d0a1f) and bright (#ffffff) backdrops.
      //      2) #btn-hud-pause keeps >= 44px height while paused in touch play (no shrink/jump behind Pause overlay).
      const pauseHudWhilePaused = await a11yMob.frame.evaluate(() => {
        const r = document.getElementById('btn-hud-pause').getBoundingClientRect();
        return { w: Math.round(r.width), h: Math.round(r.height), touchUi: document.body.dataset.touchUi };
      });
      assert.ok(pauseHudWhilePaused.w >= 44 && pauseHudWhilePaused.h >= 44,
        `#btn-hud-pause shrank while paused on touch: ${JSON.stringify(pauseHudWhilePaused)}`);
      await a11yMob.ctx.close();

      const hudContrastCtx = await openFrame({ viewport: { width: 1440, height: 900 } });
      await hudContrastCtx.frame.evaluate(() => window.__BIZARRO_MELEE__.startMode('training', 'randalls-tax-shelter'));
      await hudContrastCtx.page.waitForTimeout(300);
      const hudBtnContrasts = await hudContrastCtx.frame.evaluate(() => {
        const parse = (s) => {
          const m = s.match(/rgba?\(([^)]+)\)/);
          if (!m) return [0, 0, 0, 1];
          const p = m[1].split(/[,\s/]+/).filter(Boolean).map(Number);
          return [p[0], p[1], p[2], p.length >= 4 ? p[3] : 1];
        };
        const blend = (fg, bg) => [
          fg[0] * fg[3] + bg[0] * (1 - fg[3]),
          fg[1] * fg[3] + bg[1] * (1 - fg[3]),
          fg[2] * fg[3] + bg[2] * (1 - fg[3]),
        ];
        const lum = ([r, g, b]) => {
          const f = (c) => { const s = c / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
          return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
        };
        const ratio = (a, b) => {
          const l1 = lum(a), l2 = lum(b);
          return Math.round(((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)) * 100) / 100;
        };
        return [...document.querySelectorAll('.hud-top-right .btn')].map((el) => {
          const st = getComputedStyle(el);
          const fg = parse(st.color);
          const bg = parse(st.backgroundColor);
          return {
            id: el.id,
            dark: ratio(fg, blend(bg, [13, 10, 31])),
            bright: ratio(fg, blend(bg, [255, 255, 255])),
          };
        });
      });
      assert.equal(hudBtnContrasts.length, 3, `Expected 3 HUD top-right buttons: ${JSON.stringify(hudBtnContrasts)}`);
      for (const hc of hudBtnContrasts) {
        assert.ok(hc.dark >= 4.5 && hc.bright >= 4.5,
          `HUD button "${hc.id}" failed WCAG AA contrast (<4.5:1): ${JSON.stringify(hc)}`);
      }
      // B14. Live QA WAI-ARIA 1.2 div[aria-label] roles & modal scrollTop reset on fresh reopen:
      //      1) No generic <div> carries aria-label without a valid ARIA role (#hud-training-bar=toolbar, #touch-controls=group).
      //      2) Re-opening Pause or Settings after scrolling down in a short viewport (844x390) starts at scrollTop === 0
      //         so the heading and top controls are never hidden offscreen, while Pause -> Controller -> Pause preserves focus/scroll.
      const ariaLabelDivs = await hudContrastCtx.frame.evaluate(() => ({
        trainingBarRole: document.getElementById('hud-training-bar')?.getAttribute('role'),
        touchControlsRole: document.getElementById('touch-controls')?.getAttribute('role'),
        genericDivsWithAriaLabel: [...document.querySelectorAll('div[aria-label]:not([role])')].map((el) => el.id || el.className),
      }));
      assert.equal(ariaLabelDivs.trainingBarRole, 'toolbar', `#hud-training-bar must have role="toolbar": ${JSON.stringify(ariaLabelDivs)}`);
      assert.equal(ariaLabelDivs.touchControlsRole, 'group', `#touch-controls must have role="group": ${JSON.stringify(ariaLabelDivs)}`);
      assert.deepEqual(ariaLabelDivs.genericDivsWithAriaLabel, [],
        `Generic <div> elements with aria-label and no role violate ARIA 1.2: ${JSON.stringify(ariaLabelDivs.genericDivsWithAriaLabel)}`);
      await hudContrastCtx.ctx.close();

      const scrollResetCtx = await openFrame({ viewport: { width: 844, height: 390 }, hasTouch: true, isMobile: true });
      await scrollResetCtx.frame.click('#btn-quick-fight');
      await scrollResetCtx.frame.waitForSelector('#screen-hud:not([hidden])');
      await scrollResetCtx.page.waitForTimeout(150);
      await scrollResetCtx.frame.click('#btn-hud-pause');
      await scrollResetCtx.frame.waitForSelector('#screen-pause:not([hidden])');
      await scrollResetCtx.frame.click('#btn-pause-title');
      await scrollResetCtx.frame.waitForSelector('#screen-title:not([hidden])');
      await scrollResetCtx.frame.evaluate(() => window.__BIZARRO_MELEE__.startMode('training'));
      await scrollResetCtx.frame.waitForSelector('#screen-hud:not([hidden])');
      await scrollResetCtx.page.waitForTimeout(150);
      await scrollResetCtx.frame.click('#btn-hud-pause');
      await scrollResetCtx.frame.waitForSelector('#screen-pause:not([hidden])');
      const reopenedPauseScroll = await scrollResetCtx.frame.evaluate(() => {
        const card = document.querySelector('#screen-pause .modal-card');
        const h2 = document.getElementById('pause-modal-title');
        const cRect = card.getBoundingClientRect();
        const hRect = h2.getBoundingClientRect();
        return {
          scrollTop: card.scrollTop,
          headingVisible: hRect.top >= cRect.top && hRect.bottom <= cRect.bottom,
        };
      });
      assert.equal(reopenedPauseScroll.scrollTop, 0,
        `Re-opened Pause modal retained stale scrollTop: ${JSON.stringify(reopenedPauseScroll)}`);
      assert.equal(reopenedPauseScroll.headingVisible, true,
        `Re-opened Pause modal heading clipped above viewport: ${JSON.stringify(reopenedPauseScroll)}`);
      // Pause -> Controller opens Controller at top; Back to Pause preserves Pause scroll & focus.
      await scrollResetCtx.frame.evaluate(() => {
        const card = document.querySelector('#screen-pause .modal-card');
        card.scrollTop = 120;
      });
      await scrollResetCtx.frame.click('#btn-pause-controller');
      await scrollResetCtx.frame.waitForSelector('#screen-controller:not([hidden])');
      await scrollResetCtx.frame.evaluate(() => {
        document.querySelector('#screen-controller .modal-card').scrollTop = 200;
      });
      await scrollResetCtx.frame.click('#btn-controller-back');
      await scrollResetCtx.frame.waitForSelector('#screen-pause:not([hidden])');
      const returnedPauseState = await scrollResetCtx.frame.evaluate(() => ({
        activeId: document.activeElement?.id,
        scrollTop: document.querySelector('#screen-pause .modal-card').scrollTop,
      }));
      assert.equal(returnedPauseState.activeId, 'btn-pause-controller',
        `Returning from Controller to Pause should restore focus to btn-pause-controller: ${JSON.stringify(returnedPauseState)}`);
      assert.ok(returnedPauseState.scrollTop > 0,
        `Returning from Controller to Pause should preserve Pause scroll position: ${JSON.stringify(returnedPauseState)}`);
      await scrollResetCtx.frame.click('#btn-pause-controller');
      await scrollResetCtx.frame.waitForSelector('#screen-controller:not([hidden])');
      const reopenedCtrlScroll = await scrollResetCtx.frame.evaluate(() =>
        document.querySelector('#screen-controller .modal-card').scrollTop);
      assert.equal(reopenedCtrlScroll, 0,
        `Re-opening Controller from Pause must start at scrollTop 0, got ${reopenedCtrlScroll}`);
      await scrollResetCtx.ctx.close();

      console.log(`PASS: B12-B14 live QA WCAG 2.1 AA, ARIA 1.2 roles, modal scroll reset & touch-target regressions verified (<main> landmark, 0 generic div[aria-label], modal scrollTop reset, 7/7 visible touch SC 2.5.3 token labels, real ArrowDown scroll + Enter no-op + idle-pad focus on Bio/Results, hybrid + mobile >=44px controls, HUD buttons >= ${Math.min(...hudBtnContrasts.map((c) => Math.min(c.dark, c.bright)))}:1 dark & bright)`);
    }

    // B15. Public web build (web/) More Games cross-promo, Latest Release CTA, dpad.games link,
    //      200% zoom, mobile >= 44px touch targets, WCAG AA contrast, zero external requests, and intact HUD.
    {
      const webRoot = path.join(ROOT, 'web');
      const webServer = http.createServer((req, res) => {
        let pathname = new URL(req.url, 'http://127.0.0.1').pathname;
        if (pathname === '/') pathname = '/index.html';
        const file = path.join(webRoot, decodeURIComponent(pathname));
        if (!file.startsWith(webRoot + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
          res.writeHead(404);
          res.end('not found');
          return;
        }
        const ext = path.extname(file).toLowerCase();
        const mime = {
          '.html': 'text/html; charset=utf-8',
          '.js': 'application/javascript; charset=utf-8',
          '.css': 'text/css; charset=utf-8',
          '.svg': 'image/svg+xml',
          '.json': 'application/json',
          '.webmanifest': 'application/manifest+json',
          '.ico': 'image/x-icon',
          '.png': 'image/png',
          '.glb': 'model/gltf-binary',
        }[ext] || 'application/octet-stream';
        res.setHeader('Content-Type', mime);
        res.end(fs.readFileSync(file));
      });
      const webUrl = await listen(webServer);
      const webExtReqs = [];
      try {
        // Desktop 1280x720 + 200% text scaling + Quick Fight HUD isolation
        const wDeskCtx = await browser.newContext({ viewport: { width: 1280, height: 720 } });
        const wDeskPage = await wDeskCtx.newPage();
        wDeskPage.on('pageerror', (e) => errors.push(`web pageerror: ${e.message}`));
        wDeskPage.on('console', (msg) => { if (msg.type() === 'error') errors.push(`web console.error: ${msg.text()}`); });
        wDeskPage.on('request', (req) => {
          const u = req.url();
          if (!u.startsWith(webUrl) && !u.startsWith('data:') && !u.startsWith('blob:')) webExtReqs.push(u);
        });
        await wDeskPage.goto(`${webUrl}/`, { waitUntil: 'domcontentloaded' });
        await wDeskPage.waitForFunction(() => Boolean(window.__BIZARRO_MELEE__), null, { timeout: 15000 });
        await wDeskPage.waitForTimeout(250);

        const deskCheck = await wDeskPage.evaluate(() => {
          const card = document.querySelector('.title-card');
          const more = document.getElementById('more-games');
          const links = [...document.querySelectorAll('#screen-title a[href^="https://"]')].map((a) => ({
            href: a.href,
            target: a.target,
            rel: a.rel,
            text: a.textContent.trim(),
          }));
          const parse = (s) => {
            const m = s.match(/rgba?\(([^)]+)\)/);
            if (!m) return [0, 0, 0, 1];
            const p = m[1].split(/[,\s/]+/).filter(Boolean).map(Number);
            return [p[0], p[1], p[2], p.length >= 4 ? p[3] : 1];
          };
          const blend = (fg, bg) => [
            fg[0] * fg[3] + bg[0] * (1 - fg[3]),
            fg[1] * fg[3] + bg[1] * (1 - fg[3]),
            fg[2] * fg[3] + bg[2] * (1 - fg[3]),
          ];
          const lum = ([r, g, b]) => {
            const f = (c) => { const s = c / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
            return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
          };
          const ratio = (a, b) => {
            const l1 = lum(a), l2 = lum(b);
            return Math.round(((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)) * 100) / 100;
          };
          const cardBg = blend(parse(getComputedStyle(document.querySelector('.more-game-card')).backgroundColor), [11, 8, 27]);
          const contrasts = [
            '.release-cta-link',
            '.more-games-studio',
            '.more-game-name',
            '.more-game-desc',
            '.more-game-links a',
          ].map((sel) => {
            const el = document.querySelector(sel);
            const st = getComputedStyle(el);
            const bg = blend(parse(st.backgroundColor), cardBg);
            return { sel, ratio: ratio(parse(st.color), bg) };
          });
          return {
            hasMoreGames: Boolean(more && !more.hidden),
            overflowPx: card.scrollWidth - card.clientWidth,
            quickFightVisible: document.getElementById('btn-quick-fight').getBoundingClientRect().bottom <= 720,
            links,
            contrasts,
          };
        });
        assert.equal(deskCheck.hasMoreGames, true, 'Web landing page must display #more-games');
        assert.ok(deskCheck.overflowPx <= 1, `Web title card overflowed horizontally on 1280x720: ${deskCheck.overflowPx}px`);
        assert.equal(deskCheck.quickFightVisible, true, 'Quick Fight CTA must stay above the fold on 1280x720');
        assert.equal(deskCheck.links.length, 16, `Expected 16 external links on web title screen, got ${deskCheck.links.length}`);
        assert.ok(deskCheck.links.every((l) => l.target === '_blank' && l.rel.includes('noopener') && l.rel.includes('noreferrer')),
          `All external title links must use target="_blank" rel="noopener noreferrer": ${JSON.stringify(deskCheck.links)}`);
        assert.ok(deskCheck.contrasts.every((c) => c.ratio >= 4.5),
          `More Games element failed WCAG AA contrast (<4.5:1): ${JSON.stringify(deskCheck.contrasts)}`);

        // 200% text scaling on web build must not overflow .title-card horizontally
        await wDeskPage.addStyleTag({ content: 'html { font-size: 32px !important; }' });
        await wDeskPage.waitForTimeout(100);
        const web200Overflow = await wDeskPage.evaluate(() => {
          const card = document.querySelector('.title-card');
          return card.scrollWidth - card.clientWidth;
        });
        assert.ok(web200Overflow <= 1, `Web title card overflowed at 200% text scaling: ${web200Overflow}px`);

        // Launching Quick Fight hides #screen-title (and #more-games) and keeps HUD layout untouched
        await wDeskPage.click('#btn-quick-fight');
        await wDeskPage.waitForSelector('#screen-hud:not([hidden])');
        await wDeskPage.waitForTimeout(200);
        const hudAfterLaunch = await wDeskPage.evaluate(() => ({
          titleHidden: document.getElementById('screen-title').hidden,
          hudVisible: !document.getElementById('screen-hud').hidden,
          hudCards: document.querySelectorAll('#hud-fighters .hud-card').length,
        }));
        assert.equal(hudAfterLaunch.titleHidden, true, 'Title screen & More Games must hide when Quick Fight starts');
        assert.equal(hudAfterLaunch.hudVisible, true, 'Match HUD must show when Quick Fight starts');
        assert.equal(hudAfterLaunch.hudCards, 2, `Expected 2 HUD fighter cards in Quick Fight, got ${hudAfterLaunch.hudCards}`);
        await wDeskCtx.close();

        // Mobile 390x844 touch: zero horizontal overflow and >= 44px touch targets in #more-games
        const wMobCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
        const wMobPage = await wMobCtx.newPage();
        wMobPage.on('pageerror', (e) => errors.push(`web mob pageerror: ${e.message}`));
        wMobPage.on('console', (msg) => { if (msg.type() === 'error') errors.push(`web mob console.error: ${msg.text()}`); });
        wMobPage.on('request', (req) => {
          const u = req.url();
          if (!u.startsWith(webUrl) && !u.startsWith('data:') && !u.startsWith('blob:')) webExtReqs.push(u);
        });
        await wMobPage.goto(`${webUrl}/`, { waitUntil: 'domcontentloaded' });
        await wMobPage.waitForFunction(() => Boolean(window.__BIZARRO_MELEE__), null, { timeout: 15000 });
        await wMobPage.waitForTimeout(200);
        const mobCheck = await wMobPage.evaluate(() => {
          const card = document.querySelector('.title-card');
          const promoLinks = [...document.querySelectorAll('#more-games a')].map((a) => ({
            text: a.textContent.trim(),
            h: Math.round(a.getBoundingClientRect().height),
          }));
          return {
            overflowPx: card.scrollWidth - card.clientWidth,
            smallLinks: promoLinks.filter((l) => l.h < 44),
            totalLinks: promoLinks.length,
          };
        });
        assert.ok(mobCheck.overflowPx <= 1, `Web mobile title card overflowed horizontally: ${mobCheck.overflowPx}px`);
        assert.equal(mobCheck.totalLinks, 15, `Expected 15 links inside #more-games, got ${mobCheck.totalLinks}`);
        assert.deepEqual(mobCheck.smallLinks, [], `Mobile #more-games links under 44px: ${JSON.stringify(mobCheck.smallLinks)}`);
        await wMobCtx.close();

        assert.deepEqual(webExtReqs, [], `Web build made unexpected external requests on initial load: ${webExtReqs.join(', ')}`);
        console.log(`PASS: B15 web landing More Games cross-promo verified (16 external links, 0px overflow at 1280x720 / 200% zoom / 390x844, 15/15 >=44px mobile targets, WCAG AA >= ${Math.min(...deskCheck.contrasts.map((c) => c.ratio))}:1, HUD untouched, 0 external requests)`);
      } finally {
        webServer.close();
      }
    }

    assert.equal(externalRequests.length, 0, `Unexpected external network requests: ${externalRequests.join(', ')}`);
    assert.equal(errors.length, 0, `Browser errors detected:\n${errors.join('\n')}`);
    console.log('PASS: Zero external network requests and zero console/page errors!');
    console.log(`Screenshots saved to: ${OUT_DIR}`);
  } finally {
    await browser.close();
    hostServer.close();
    gameServer.close();
    fs.rmSync(extractDir, { recursive: true, force: true });
  }
}

await runUnitTests();
await runBrowserProof();
console.log('\nALL BIZARRO MELEE CHECKS PASSED!');
