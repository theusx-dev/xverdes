process.on('uncaughtException', e => {
  console.error('\nERRO: ' + (e.stack || e.message));
  if (!process.pkg) process.exit(1);
  console.error('\nTire um print desta janela. Aperte Enter para fechar.');
  process.stdin.resume();
  process.stdin.once('data', () => process.exit(1));
});
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

let PORT = Number(process.env.PORT) || 3000;
const DATA = process.env.DATA_FILE || path.join(process.pkg ? path.dirname(process.execPath) : __dirname, 'data.json');

/* ---------- contas ---------- */
let db = { users: {} };
const changed = new Set(); // contas que precisam ser salvas
const mark = k => changed.add(k);
let pool = null, saving = false;

async function load() {
  if (process.env.DATABASE_URL) {
    const { Pool } = require('pg');
    pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 3 });
    pool.on('error', e => console.error('banco:', e.message));
    await pool.query('CREATE TABLE IF NOT EXISTS xv_users (key text PRIMARY KEY, data jsonb NOT NULL)');
    for (const row of (await pool.query('SELECT key, data FROM xv_users')).rows) db.users[row.key] = row.data;
    console.log('Banco de dados conectado');
  } else {
    try { db = JSON.parse(fs.readFileSync(DATA, 'utf8')); }
    catch (e) { if (e.code !== 'ENOENT') throw new Error('data.json ilegivel, parando para nao apagar contas: ' + e.message); }
  }
  Object.values(db.users).forEach(upgrade);
}
async function save() {
  if (!changed.size || saving) return;
  saving = true;
  const keys = [...changed];
  changed.clear();
  try {
    if (pool) {
      for (const k of keys)
        await pool.query('INSERT INTO xv_users (key, data) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET data = $2', [k, JSON.stringify(db.users[k])]);
    } else {
      fs.writeFileSync(DATA + '.tmp', JSON.stringify(db));
      fs.renameSync(DATA + '.tmp', DATA);
    }
  } catch (e) { keys.forEach(mark); console.error('erro ao salvar:', e.message); }
  saving = false;
}
setInterval(save, 3000);
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, async () => {
  while (saving) await new Promise(r => setTimeout(r, 100));
  await save();
  process.exit(0);
});

// preco na loja; null = so em caixas ou no passe
const SKINS = { poeira: 0, oceano: 60, floresta: 120, lava: 250, neon: 400, galaxia: 700, ouro: 1200, xverde: 2000,
  menta: null, rosa: null, carvao: null, gelo: null, toxico: null, brasa: null, tempestade: null, arcoiris: null, campeao: null };
const BOX_PRICE = 150;
const BOX = [ // raridade, chance %, skins
  ['Comum', 60, ['menta', 'rosa', 'carvao']], ['Rara', 28, ['gelo', 'toxico']], ['Épica', 10, ['brasa', 'tempestade']], ['Lendária', 2, ['arcoiris']]
];
const PASS_XP = 100, PASS_MAX = 20;
const passReward = level => level === PASS_MAX ? { skin: 'campeao' } : level % 5 === 0 ? { box: 1 } : { coins: 30 + level * 5 };
const MISSIONS = [
  { id: 'eat', text: 'Absorva 100 objetos', goal: 100, coins: 50, xp: 40 }, { id: 'kill', text: 'Engula 3 tornados', goal: 3, coins: 60, xp: 50 },
  { id: 'play', text: 'Jogue 5 partidas', goal: 5, coins: 40, xp: 40 }, { id: 'win', text: 'Vença 1 partida com jogadores', goal: 1, coins: 60, xp: 60 },
  { id: 'house', text: 'Engula 10 casas', goal: 10, coins: 50, xp: 50 }, { id: 'skill', text: 'Use habilidades 20 vezes', goal: 20, coins: 30, xp: 30 }
];
function upgrade(u) {
  u.xp ||= 0; u.boxes ||= 0; u.level ||= 0;
  if (!u.missions) u.missions = { day: '', list: [] };
  delete u.daily;
}
const hash = (pass, salt) => crypto.scryptSync(pass, salt, 32).toString('hex');
const sha = t => crypto.createHash('sha256').update(t).digest('hex');
const today = () => new Date().toISOString().slice(0, 10);
const get = k => Object.prototype.hasOwnProperty.call(db.users, k) ? db.users[k] : null;

function missions(u) {
  if (u.missions.day !== today()) {
    const pool3 = [...MISSIONS].sort(() => Math.random() - 0.5).slice(0, 3);
    u.missions = { day: today(), list: pool3.map(m => ({ id: m.id, n: 0 })) };
  }
  return u.missions.list;
}
const online = new Map(); // key -> ws

function profile(k) {
  const u = get(k);
  const list = missions(u).map(x => { const d = MISSIONS.find(m => m.id === x.id); return { ...d, n: Math.min(x.n, d.goal) }; });
  return { name: u.name, coins: u.coins, skins: u.skins, skin: u.skin, elo: u.elo, wins: u.wins, losses: u.losses, xp: u.xp, level: u.level, boxes: u.boxes, missions: list };
}
const card = k => ({ name: get(k).name, elo: get(k).elo, online: online.has(k), playing: !!online.get(k)?.room });
function sendMe(k) {
  const ws = online.get(k), u = get(k);
  if (!ws) return;
  const top = Object.keys(db.users).sort((a, b) => db.users[b].elo - db.users[a].elo).slice(0, 10).map(card);
  const party = ws.party ? ws.party.map(w => get(w.key).name) : [];
  send(ws, {
    t: 'me', me: profile(k), friends: u.friends.map(card), requests: u.requests.map(card), top, party,
    clan: u.clan || null, clans: clanRanking().slice(0, 10), myClan: clanRanking().find(c => c.name === u.clan) || null,
    members: u.clan ? Object.values(db.users).filter(x => x.clan === u.clan).map(x => ({ name: x.name, pts: x.week?.id === week() ? x.week.pts : 0 })).sort((a, b) => b.pts - a.pts) : [],
    boxInfo: { price: BOX_PRICE, odds: BOX }, pass: Array.from({ length: PASS_MAX }, (_, i) => passReward(i + 1))
  });
}
function addXp(k, xp) {
  const u = get(k);
  u.xp += xp;
  while (u.level < PASS_MAX && u.xp >= (u.level + 1) * PASS_XP) {
    const r = passReward(++u.level);
    if (r.coins) u.coins += r.coins;
    if (r.box) u.boxes += r.box;
    if (r.skin && !u.skins.includes(r.skin)) u.skins.push(r.skin);
    if (online.has(k)) toast(online.get(k), `Passe: nível ${u.level} liberado!`);
  }
  mark(k);
}
function progress(k, id, n = 1) {
  const u = get(k), x = missions(u).find(m => m.id === id);
  if (!x) return;
  const d = MISSIONS.find(m => m.id === id);
  if (x.n >= d.goal) return;
  x.n += n;
  mark(k);
  if (x.n >= d.goal) {
    u.coins += d.coins; addXp(k, d.xp);
    if (online.has(k)) toast(online.get(k), `Missão completa: +${d.coins} moedas`);
  }
}
const notifyFriends = k => get(k)?.friends.forEach(sendMe);
const send = (ws, m) => ws.readyState === 1 && ws.send(JSON.stringify(m));
const toast = (ws, msg) => send(ws, { t: 'toast', msg });

/* ---------- partidas ---------- */
const TICK = 1 / 30;
const rooms = new Set();
let rankedQueue = [];
const teamQueue = { t2: [], t3: [] }; // cada entrada e um grupo de jogadores
const MAPS = ['campo', 'cidade', 'deserto', 'neve', 'vulcao'];
const TEAM_MODES = ['t2', 't3'];
let nextId = 1;
const rand = (a, b) => a + Math.random() * (b - a);

function spawnPoint(r) {
  const a = rand(0, Math.PI * 2), d = Math.sqrt(Math.random()) * r;
  return { x: Math.cos(a) * d, z: Math.sin(a) * d };
}
// tipo: 0 arbusto, 1 arvore, 2 carro, 3 casa | power: 4 turbo, 5 escudo, 6 ima
const MIN_R = [0, 2.2, 3.4, 5];
const VALUE = [0.5, 1.4, 3, 7];
function makeItem(radius, map) {
  const p = spawnPoint(radius), n = Math.random();
  const cut = map === 'cidade' ? [0.3, 0.42, 0.67, 0.96] : [0.55, 0.8, 0.91, 0.97]; // cidade: mais carros e casas
  const type = n < cut[0] ? 0 : n < cut[1] ? 1 : n < cut[2] ? 2 : n < cut[3] ? 3 : 4 + Math.floor(Math.random() * 3);
  return { id: nextId++, type, x: +p.x.toFixed(1), z: +p.z.toFixed(1) };
}

const RULES = {
  casual: { size: 100, time: Infinity, wait: 0, items: 260 },
  br: { size: 110, time: 180, wait: 15, items: 280 },
  inf: { size: 80, time: 120, wait: 15, items: 200 },
  boss: { size: 80, time: 180, wait: 10, items: 220 },
  ranked: { size: 70, time: 120, wait: 3, items: 150 },
  duel: { size: 70, time: 120, wait: 3, items: 150 },
  t2: { size: 90, time: 150, wait: 3, items: 220 },
  t3: { size: 100, time: 180, wait: 3, items: 260 }
};
function createRoom(mode) {
  const r = RULES[mode], map = MAPS[Math.floor(Math.random() * MAPS.length)];
  const room = { watchers: new Set(), mode, map, size: r.size, zone: r.size, time: r.time, wait: r.wait, max: r.items, players: new Map(), items: new Map(), started: false, over: false, pending: [], meteors: [], clones: [], giant: null, nextEvent: 25 };
  for (let i = 0; i < r.items; i++) { const it = makeItem(r.size, map); room.items.set(it.id, it); }
  rooms.add(room);
  return room;
}

const TIMERS = ['dashing', 'shield', 'turbo', 'magnet', 'pulling', 'stun', 'air', 'cd_dash', 'cd_pull', 'cd_zap', 'cd_clone', 'cd_jump'];
function spawn(p, room) {
  Object.assign(p, spawnPoint(room.zone * 0.8), { r: 1.5, vx: 0, vz: 0, alive: true, dead: 0 });
  for (const k of TIMERS) p[k] = 0;
  p.shield = 3;
}

function join(ws, room, team) {
  leave(ws);
  const p = { id: nextId++, ws, key: ws.key, ix: 0, iz: 0, coins: 0, kills: 0, played: 0, eaten: 0, damage: 0 };
  p.team = team ?? p.id;
  spawn(p, room);
  if (room.mode === 'ranked' || room.mode === 'duel') { p.x = (room.players.size ? 1 : -1) * room.size * 0.5; p.z = 0; }
  if (team != null) { p.x = (team ? 1 : -1) * room.size * 0.5; p.z = ([...room.players.values()].filter(o => o.team === team).length - 1) * 8; }
  room.players.set(p.id, p);
  ws.room = room; ws.player = p;
  send(ws, joinedMsg(room, p.id, p.team));
  notifyFriends(ws.key);
}

// espectadores
function unwatch(ws) {
  if (!ws.watching) return;
  ws.watching.watchers.delete(ws);
  ws.watching = null;
}
function endWatch(room) {
  for (const w of room.watchers) { w.watching = null; send(w, { t: 'left' }); }
  room.watchers.clear();
}
function joinedMsg(room, id, team) {
  return { t: 'joined', id, mode: room.mode, map: room.map, size: room.size, team, items: [...room.items.values()] };
}
function unqueue(ws) {
  rankedQueue = rankedQueue.filter(w => w !== ws);
  for (const m of Object.keys(teamQueue)) teamQueue[m] = teamQueue[m].filter(g => !g.includes(ws));
}
const aliveTeams = room => new Set([...room.players.values()].filter(p => p.alive).map(p => p.team));

function leave(ws) {
  unqueue(ws);
  unwatch(ws);
  const room = ws.room, p = ws.player;
  if (!room) return;
  room.players.delete(p.id);
  ws.room = ws.player = null;
  reward(p, false);
  const left = [...room.players.values()];
  // sair no meio de uma partida pode dar a vitoria a quem ficou
  if (!['casual', 'inf', 'boss'].includes(room.mode) && !room.over && left.length) {
    const playingNow = room.started || (room.mode !== 'br' && !room.code);
    if (playingNow && new Set(left.map(o => o.team)).size === 1) finish(room, left, p);
  }
  if (room.host === p.key && room.players.size) room.host = [...room.players.values()][0].key;
  if (!room.players.size && rooms.has(room)) { rooms.delete(room); endWatch(room); }
  notifyFriends(ws.key);
  sendMe(ws.key);
}

const week = () => { const d = new Date(); d.setUTCDate(d.getUTCDate() - (d.getUTCDay() + 6) % 7); return d.toISOString().slice(0, 10); };
function clanPoints(k, n) {
  const u = get(k);
  if (!u.clan) return;
  if (u.week?.id !== week()) u.week = { id: week(), pts: 0 };
  u.week.pts += n; mark(k);
}
function clanRanking() {
  const total = new Map();
  for (const u of Object.values(db.users)) {
    if (!u.clan) continue;
    const c = total.get(u.clan) || { name: u.clan, pts: 0, members: 0 };
    c.members++;
    if (u.week?.id === week()) c.pts += u.week.pts;
    total.set(u.clan, c);
  }
  return [...total.values()].sort((a, b) => b.pts - a.pts);
}
function reward(p, won) {
  const u = get(p.key), c = Math.floor(p.coins);
  if (c > 0) { u.coins += c; p.coins -= c; mark(p.key); }
  if (p.rewarded) return;
  p.rewarded = true;
  if (p.played < 20 && !won) return; // evita farmar entrando e saindo
  progress(p.key, 'play');
  clanPoints(p.key, 1 + p.kills * 2 + (won && !p.private ? 10 : 0));
  addXp(p.key, 20 + p.kills * 5 + (won ? 30 : 0) + Math.min(30, Math.floor(p.eaten / 5)));
}

function finish(room, winners, leaver) {
  room.over = true;
  const podium = [...room.players.values()]
    .sort((a, b) => winners.includes(b) - winners.includes(a) || b.damage - a.damage || b.kills - a.kills || b.r - a.r)
    .slice(0, 3).map(p => ({ n: get(p.key).name, skin: get(p.key).skin }));
  let delta = 0;
  if (room.mode === 'ranked' && winners.length === 1) {
    const loser = leaver || [...room.players.values()].find(p => p !== winners[0]);
    if (loser) {
      const w = get(winners[0].key), l = get(loser.key);
      delta = Math.max(1, Math.round(32 * (1 - 1 / (1 + 10 ** ((l.elo - w.elo) / 400)))));
      w.elo += delta; l.elo = Math.max(0, l.elo - delta);
      w.wins++; l.losses++;
      mark(winners[0].key); mark(loser.key);
      if (leaver) sendMe(loser.key);
    }
  }
  // sala privada nao da bonus de vitoria, para ninguem farmar combinando resultado
  const bonus = room.code ? 0 : { ranked: 40, br: 60, inf: 30, boss: 60, t2: 30, t3: 30, duel: 10, casual: 0 }[room.mode];
  for (const p of winners) {
    get(p.key).coins += bonus; mark(p.key);
    if (!room.code) progress(p.key, 'win');
  }
  const names = winners.map(p => get(p.key).name).join(', ');
  for (const p of room.players.values()) { p.private = !!room.code; reward(p, winners.includes(p)); }
  for (const p of [...room.players.values()]) {
    const won = winners.includes(p);
    send(p.ws, { t: 'over', mode: room.mode, winner: names || null, delta, won, podium });
    p.ws.room = p.ws.player = null;
    notifyFriends(p.key); sendMe(p.key);
  }
  room.players.clear();
  rooms.delete(room);
  endWatch(room);
}

function shrink(p, factor) {
  if (p.shield > 0 || p.air > 0) return;
  p.r = Math.max(1, p.r * factor);
}

function worldEvents(room, list, dt, events) {
  if (!['casual', 'br', 'boss'].includes(room.mode)) return;
  if (room.mode !== 'boss') room.nextEvent -= dt;
  if (room.nextEvent <= 0) {
    room.nextEvent = 35;
    if (Math.random() < 0.5) {
      events.push({ e: 'alert', msg: '☄️ Chuva de meteoros!' });
      for (let i = 0; i < 14; i++) {
        const target = i < list.length ? list[i] : spawnPoint(room.zone);
        room.meteors.push({ x: target.x, z: target.z, t: 2 + Math.random() * 3 });
        events.push({ e: 'mark', x: target.x, z: target.z, t: room.meteors.at(-1).t });
      }
    } else {
      events.push({ e: 'alert', msg: '🌪️ Tornado gigante chegando!' });
      const a = rand(0, Math.PI * 2), d = room.zone;
      room.giant = { x: Math.cos(a) * d, z: Math.sin(a) * d, vx: -Math.cos(a) * d / 8, vz: -Math.sin(a) * d / 8, t: 16 };
    }
  }
  for (const m of room.meteors) {
    m.t -= dt;
    if (m.t <= 0) for (const p of list) if (p.alive && Math.hypot(p.x - m.x, p.z - m.z) < 6 + p.r * 0.5) shrink(p, 0.75);
  }
  room.meteors = room.meteors.filter(m => m.t > 0);
  const g = room.giant;
  if (g) {
    g.t -= dt; g.x += g.vx * dt; g.z += g.vz * dt;
    for (const p of list) if (p.alive && Math.hypot(p.x - g.x, p.z - g.z) < 9 + p.r) shrink(p, 1 - dt * 0.3);
    if (g.t <= 0) room.giant = null;
  }
}

const MIN_PLAYERS = { br: 2, inf: 2, boss: 1 };
function begin(room, list, events) {
  if (room.mode === 'inf' || room.mode === 'boss') list.forEach(p => p.team = 0); // do mesmo lado nao se engolem
  if (room.mode === 'boss') list.forEach(p => p.r = 3.6); // aguenta tres pancadas
  if (room.mode === 'inf') infect(list[crypto.randomInt(list.length)], events);
  if (room.mode === 'boss') {
    const hp = 1200 + 1100 * list.length;
    room.boss = { x: 0, z: -room.size * 0.85, hp, max: hp, meteor: 8 }; // nasce na borda
    events.push({ e: 'alert', msg: '🌀 O furacão chegou! Absorva objetos e dê arrancada nele' });
  }
}
function infect(p, events) {
  p.team = -1; p.shield = 0; p.stun = 1;
  events.push({ e: 'alert', msg: `🦠 ${get(p.key).name} foi infectado!` });
}
function bossFight(room, list, dt, events) {
  const b = room.boss;
  const target = list.filter(p => p.alive).sort((a, c) => Math.hypot(a.x - b.x, a.z - b.z) - Math.hypot(c.x - b.x, c.z - b.z))[0];
  if (target) {
    const dx = target.x - b.x, dz = target.z - b.z, d = Math.hypot(dx, dz) || 1;
    b.x += dx / d * 7 * dt; b.z += dz / d * 7 * dt;
  }
  b.meteor -= dt;
  if (b.meteor <= 0) {
    b.meteor = 7;
    for (const p of list) if (p.alive) { room.meteors.push({ x: p.x, z: p.z, t: 2.5 }); events.push({ e: 'mark', x: p.x, z: p.z, t: 2.5 }); }
  }
  for (const p of list) {
    if (!p.alive) {
      // um colega por perto levanta na hora
      const friend = list.find(o => o.alive && Math.hypot(o.x - p.x, o.z - p.z) < o.r + 2);
      if (friend) { p.alive = true; p.r = 2; p.shield = 3; events.push({ e: 'alert', msg: `💚 ${get(friend.key).name} levantou ${get(p.key).name}` }); }
      continue;
    }
    if (Math.hypot(p.x - b.x, p.z - b.z) > 9 + p.r * 0.6) continue;
    if (p.dashing > 0) {
      p.dashing = 0; b.hp -= p.r * 10; p.damage += p.r * 10; p.shield = Math.max(p.shield, 1);
      const d = Math.hypot(p.x - b.x, p.z - b.z) || 1;
      p.vx = (p.x - b.x) / d * 80; p.vz = (p.z - b.z) / d * 80;
      events.push({ e: 'zap', x: b.x, z: b.z });
    } else if (p.shield <= 0 && p.air <= 0) {
      // pancada: empurra, encolhe e da um instante de protecao; pequeno demais, cai
      const d = Math.hypot(p.x - b.x, p.z - b.z) || 1;
      p.vx = (p.x - b.x) / d * 90; p.vz = (p.z - b.z) / d * 90; p.shield = 1.5;
      if (p.r <= 1.8) { p.r = 1.5; p.alive = false; p.dead = 8; } else p.r *= 0.7;
    }
  }
}

function step(room, dt) {
  const events = [], list = [...room.players.values()];
  if (room.wait > 0) {
    if (room.code && !room.go) return events; // sala privada: espera o dono
    const min = MIN_PLAYERS[room.mode] || 0;
    if (list.length >= min) room.wait -= dt;
    else room.wait = RULES[room.mode].wait;
    return events;
  }
  if (!room.started) { room.started = true; begin(room, list, events); }
  room.time -= dt;
  if (room.mode !== 'casual' && room.mode !== 'boss') room.zone = room.size * Math.max(0.2, Math.min(1, room.time / (RULES[room.mode].time * 0.85)));

  for (const p of list) {
    p.played += dt;
    if (!p.alive) { p.dead -= dt; if (p.dead <= 0 && (room.mode === 'casual' || room.mode === 'boss')) spawn(p, room); continue; }
    for (const k of TIMERS) p[k] = Math.max(0, p[k] - dt);
    const speed = (30 - Math.min(p.r, 12)) * (p.turbo > 0 ? 1.6 : 1) * (p.stun > 0 ? 0 : 1) * (p.team === -1 ? 1.12 : 1);
    const ease = Math.min(1, dt * 10); // quanto maior, mais rapido acelera e freia
    p.vx += (p.ix * speed - p.vx) * ease;
    p.vz += (p.iz * speed - p.vz) * ease;
    p.x += p.vx * dt; p.z += p.vz * dt;
    const d = Math.hypot(p.x, p.z);
    if (d > room.zone) {
      if (room.mode === 'casual' || room.mode === 'boss') { p.x *= room.zone / d; p.z *= room.zone / d; }
      else p.r = Math.max(1, p.r - dt * 0.8); // fora da zona voce encolhe
    }
    if (p.air > 0) continue; // pulando
    const reach = p.r * (p.magnet > 0 ? 3 : 1.2) + (p.pulling > 0 ? 9 : 0);
    let ate = 0;
    for (const it of room.items.values()) {
      const need = MIN_R[it.type] || 0;
      if (p.r < need || (it.x - p.x) ** 2 + (it.z - p.z) ** 2 > reach * reach) continue;
      room.items.delete(it.id);
      events.push({ e: 'eat', item: it.id, by: p.id });
      if (it.type === 4) p.turbo = 6;
      else if (it.type === 5) p.shield = 6;
      else if (it.type === 6) p.magnet = 8;
      else {
        p.r = Math.min(18, Math.sqrt(p.r * p.r + VALUE[it.type]));
        p.coins += VALUE[it.type] * 0.2; ate++; p.eaten++;
        if (room.boss) { room.boss.hp -= VALUE[it.type] * 0.5; p.damage += VALUE[it.type] * 0.5; }
        if (it.type === 3) progress(p.key, 'house');
      }
    }
    if (ate) progress(p.key, 'eat', ate);
  }

  worldEvents(room, list, dt, events);
  if (room.boss) bossFight(room, list, dt, events);

  for (const c of room.clones) { c.t -= dt; c.x += c.vx * dt; c.z += c.vz * dt; }
  room.clones = room.clones.filter(c => c.t > 0 && !list.some(p => p.alive && p.team !== c.team && Math.hypot(p.x - c.x, p.z - c.z) < p.r + 1));

  for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
    let a = list[i], b = list[j];
    if (!a.alive || !b.alive || a.air > 0 || b.air > 0 || a.team === b.team) continue;
    if (b.r > a.r) [a, b] = [b, a];
    const d = Math.hypot(a.x - b.x, a.z - b.z);
    if (d > a.r + b.r * 0.3) continue;
    if (room.mode === 'inf') {
      const sick = a.team === -1 ? a : b, healthy = sick === a ? b : a;
      if (healthy.shield <= 0) { infect(healthy, events); sick.kills++; progress(sick.key, 'kill'); }
      continue;
    }
    if (a.r > b.r * 1.15 && b.shield <= 0) {
      b.alive = false; b.dead = 3;
      a.r = Math.min(18, Math.sqrt(a.r * a.r + b.r * b.r * 0.6));
      a.coins += 10; a.kills++;
      progress(a.key, 'kill');
      events.push({ e: 'kill', a: get(a.key).name, b: get(b.key).name });
    } else { // ricochete
      const nx = (a.x - b.x) / (d || 1), nz = (a.z - b.z) / (d || 1);
      a.vx += nx * 45; a.vz += nz * 45; b.vx -= nx * 45; b.vz -= nz * 45;
    }
  }

  while (room.items.size < room.max) {
    const it = makeItem(room.zone, room.map);
    room.items.set(it.id, it);
    events.push({ e: 'new', item: it });
  }

  if (room.mode === 'boss') {
    if (room.boss.hp <= 0) events.push({ e: 'end', winners: list });
    else if (room.time <= 0 || list.every(p => !p.alive)) events.push({ e: 'end', winners: [] });
  } else if (room.mode === 'inf') {
    const healthy = list.filter(p => p.team !== -1);
    if (!healthy.length) events.push({ e: 'end', winners: list.filter(p => p.kills > 0) });
    else if (healthy.length === list.length) infect(list[crypto.randomInt(list.length)], events); // o infectado saiu
    else if (room.time <= 0) events.push({ e: 'end', winners: healthy });
  } else if (room.mode !== 'casual') {
    if (aliveTeams(room).size <= 1) events.push({ e: 'end', winners: list.filter(p => aliveTeams(room).has(p.team)) });
    else if (room.time <= 0) {
      const score = new Map();
      for (const p of list) if (p.alive) score.set(p.team, (score.get(p.team) || 0) + p.r);
      const rank = [...score].sort((a, b) => b[1] - a[1]);
      const tie = Math.abs(rank[0][1] - rank[1][1]) < 0.05;
      events.push({ e: 'end', winners: tie ? [] : list.filter(p => p.team === rank[0][0]) });
    }
  }
  return events;
}

let frame = 0;
function loop() {
  frame++;
  for (const room of rooms) {
    const events = step(room, TICK);
    const end = events.find(e => e.e === 'end');
    room.pending = room.pending.concat(events.filter(e => e.e !== 'end'));
        const now = Date.now();
    const view = p => ({
      id: p.id, vx: +p.vx.toFixed(1), vz: +p.vz.toFixed(1), n: get(p.key).name, skin: get(p.key).skin, team: p.team, x: +p.x.toFixed(2), z: +p.z.toFixed(2), r: +p.r.toFixed(2),
      a: p.alive, sh: p.shield > 0, pu: p.pulling > 0, st: p.stun > 0, turbo: p.turbo > 0, air: +p.air.toFixed(2), k: p.kills, em: p.emoteUntil > now ? p.emote : null
    });
    const players = [...room.players.values()].map(view);
    for (const c of room.clones) players.push({ id: c.id, n: c.n, skin: c.skin, team: c.team, x: +c.x.toFixed(2), z: +c.z.toFixed(2), r: c.r, a: true, clone: true, air: 0, k: 0 });
    const msg = {
      t: 's', zone: +room.zone.toFixed(1), time: room.time === Infinity ? null : Math.ceil(room.time), wait: Math.ceil(Math.max(0, room.wait)),
      lobby: !room.started && room.players.size < (MIN_PLAYERS[room.mode] || 0),
      giant: (room.boss || room.giant) && { x: +(room.boss || room.giant).x.toFixed(1), z: +(room.boss || room.giant).z.toFixed(1) },
      boss: room.boss && { hp: Math.max(0, Math.ceil(room.boss.hp)), max: room.boss.max },
      code: room.code && !room.go ? room.code : null, host: room.host ? get(room.host)?.name : null,
      events: room.pending, players
    };
    room.pending = [];
    for (const w of room.watchers) send(w, msg);
    for (const p of room.players.values()) {
      msg.cd = { dash: Math.ceil(p.cd_dash), pull: Math.ceil(p.cd_pull), zap: Math.ceil(p.cd_zap), clone: Math.ceil(p.cd_clone), jump: Math.ceil(p.cd_jump) };
      send(p.ws, msg);
    }
    if (end) finish(room, end.winners);
  }
}

function useSkill(room, p, s) {
  if (!['dash', 'pull', 'zap', 'clone', 'jump'].includes(s) || p['cd_' + s] > 0 || p.stun > 0) return;
  if (s === 'dash') {
    p.dashing = 0.6;
    let x = p.ix, z = p.iz;
    if (!x && !z) { const l = Math.hypot(p.vx, p.vz) || 1; x = p.vx / l; z = p.vz / l; } // parado: segue o embalo
    p.vx += x * 130; p.vz += z * 130; p.cd_dash = 5;
  }
  if (s === 'pull') { p.pulling = 1.5; p.cd_pull = 12; }
  if (s === 'jump') { p.air = 1.2; p.cd_jump = 8; }
  if (s === 'clone') {
    const l = Math.hypot(p.ix, p.iz), a = rand(0, 7);
    const dx = l > 0.1 ? -p.ix / l : Math.cos(a), dz = l > 0.1 ? -p.iz / l : Math.sin(a);
    room.clones.push({ id: -(nextId++), n: get(p.key).name, skin: get(p.key).skin, team: p.team, x: p.x, z: p.z, r: +p.r.toFixed(2), vx: dx * 14, vz: dz * 14, t: 4 });
    p.cd_clone = 14;
  }
  if (s === 'zap') {
    const near = [...room.players.values()].filter(o => o.alive && o.team !== p.team && o.air <= 0)
      .map(o => [o, Math.hypot(o.x - p.x, o.z - p.z)]).filter(x => x[1] < 25 + p.r).sort((a, b) => a[1] - b[1])[0];
    if (!near) return toast(p.ws, 'Nenhum inimigo perto');
    if (near[0].shield <= 0) near[0].stun = 1.5;
    room.pending.push({ e: 'zap', x: near[0].x, z: near[0].z });
    p.cd_zap = 10;
  }
  progress(p.key, 'skill');
}

/* ---------- grupos e filas ---------- */
const partyOf = ws => ws.party || [ws];
function leaveParty(ws) {
  const party = ws.party;
  if (!party) return;
  party.forEach(unqueue);
  party.splice(party.indexOf(ws), 1);
  ws.party = null;
  if (party.length === 1) party[0].party = null;
  for (const w of [ws, ...party]) if (w.key) sendMe(w.key);
}
// so o lider escolhe o modo; o grupo entra junto
function leader(ws) {
  if (ws.party && ws.party[0] !== ws) { toast(ws, 'Só o líder do grupo escolhe o modo'); return false; }
  if (partyOf(ws).some(w => w !== ws && w.room)) { toast(ws, 'Espere o grupo sair da partida'); return false; }
  return true;
}
function enterOpen(ws, mode, max) {
  if (!leader(ws)) return;
  const group = partyOf(ws);
  if (ws.room?.mode === mode) return;
  group.forEach(leave);
  const room = [...rooms].find(r => r.mode === mode && !r.code && (mode === 'casual' || !r.started) && r.players.size + group.length <= max) || createRoom(mode);
  group.forEach(w => join(w, room));
}
function queueTeam(ws, mode) {
  if (!leader(ws)) return;
  const size = mode === 't2' ? 2 : 3, group = [...partyOf(ws)];
  if (group.length > size) return toast(ws, `Grupo grande demais para ${size}v${size}`);
  group.forEach(leave);
  teamQueue[mode].push(group);
  const teams = [[], []], used = [];
  for (const g of [...teamQueue[mode]].sort((a, b) => b.length - a.length)) {
    const t = teams.find(t => t.length + g.length <= size);
    if (t) { t.push(...g); used.push(g); }
  }
  if (teams.every(t => t.length === size)) {
    teamQueue[mode] = teamQueue[mode].filter(g => !used.includes(g));
    const room = createRoom(mode);
    teams.forEach((t, i) => t.forEach(w => join(w, room, i)));
  } else {
    const waiting = teamQueue[mode].flat();
    waiting.forEach(w => send(w, { t: 'queue', text: `${size}v${size}: ${waiting.length}/${size * 2} jogadores na fila` }));
  }
}

/* ---------- mensagens ---------- */
const attempts = new Map(); // ip -> contagem por minuto
setInterval(() => attempts.clear(), 60000);
const EMOTES = ['👋', '😂', '😎', '😡', '🌪️', 'GG'];

function login(ws, key, token) {
  const old = online.get(key);
  if (old && old !== ws) { toast(old, 'Sua conta entrou em outro lugar'); leave(old); leaveParty(old); old.key = null; old.close(); }
  ws.key = key;
  online.set(key, ws);
  if (token) send(ws, { t: 'token', token });
  sendMe(key); notifyFriends(key);
}

const handlers = {
  register(ws, m) {
    const name = String(m.name || '').trim(), pass = String(m.pass || '');
    if (!/^[A-Za-z0-9_]{3,16}$/.test(name)) return toast(ws, 'Nome: 3 a 16 letras, numeros ou _');
    if (pass.length < 6 || pass.length > 64) return toast(ws, 'Senha: pelo menos 6 caracteres');
    const key = name.toLowerCase();
    if (get(key) || key in Object.prototype) return toast(ws, 'Esse nome ja existe');
    const salt = crypto.randomBytes(16).toString('hex'), token = crypto.randomBytes(24).toString('hex');
    db.users[key] = { name, salt, pass: hash(pass, salt), token: sha(token), coins: 0, skins: ['poeira'], skin: 'poeira', elo: 1000, wins: 0, losses: 0, friends: [], requests: [] };
    upgrade(db.users[key]);
    mark(key);
    login(ws, key, token);
  },
  login(ws, m) {
    const key = String(m.name || '').trim().toLowerCase(), u = get(key);
    if (!u || hash(String(m.pass || '').slice(0, 64), u.salt) !== u.pass) return toast(ws, 'Nome ou senha errados');
    const token = crypto.randomBytes(24).toString('hex');
    u.token = sha(token); mark(key);
    login(ws, key, token);
  },
  resume(ws, m) {
    const h = sha(String(m.token || ''));
    const key = Object.keys(db.users).find(k => db.users[k].token === h);
    if (key) login(ws, key); else send(ws, { t: 'logout' });
  },
  casual(ws) { enterOpen(ws, 'casual', 12); },
  br(ws) { enterOpen(ws, 'br', 12); },
  inf(ws) { enterOpen(ws, 'inf', 12); },
  boss(ws) { enterOpen(ws, 'boss', 8); },
  createRoom(ws, m) {
    if (!['casual', 'br', 'inf', 'boss'].includes(m.mode) || !leader(ws)) return;
    const group = [...partyOf(ws)];
    group.forEach(leave);
    const room = createRoom(m.mode);
    do room.code = Array.from({ length: 5 }, () => 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'[crypto.randomInt(31)]).join('');
    while ([...rooms].some(r => r !== room && r.code === room.code));
    room.host = ws.key;
    if (m.mode === 'casual') room.go = true; else room.wait = 3;
    group.forEach(w => join(w, room));
    if (m.mode === 'casual') toast(ws, 'Código da sala: ' + room.code);
  },
  joinRoom(ws, m) {
    const code = String(m.code || '').trim().toUpperCase();
    const n = (ws.codeTries = (ws.codeTries || 0) + 1);
    if (n > 30) return toast(ws, 'Muitas tentativas, reconecte');
    const room = code && [...rooms].find(r => r.code === code);
    if (!room) return toast(ws, 'Sala não encontrada');
    if (ws.room === room) return;
    if (room.players.size >= 12) return toast(ws, 'Sala cheia');
    if (room.started && room.mode !== 'casual') return toast(ws, 'A partida já começou');
    ws.codeTries = 0;
    join(ws, room);
  },
  startRoom(ws) {
    const room = ws.room;
    if (!room?.code || room.host !== ws.key) return;
    if (room.players.size < (MIN_PLAYERS[room.mode] || 1)) return toast(ws, 'Falta mais gente na sala');
    room.go = true;
  },
  watch(ws, m) {
    const k = String(m.name || '').toLowerCase(), room = online.get(k)?.room;
    if (!get(ws.key).friends.includes(k) || !room) return toast(ws, 'Esse amigo não está em partida');
    leave(ws);
    ws.watching = room; room.watchers.add(ws);
    send(ws, joinedMsg(room, 0, null));
  },
  joinClan(ws, m) {
    const name = String(m.name || '').trim().toUpperCase(), u = get(ws.key);
    if (!/^[A-Z0-9_]{3,12}$/.test(name)) return toast(ws, 'Clã: 3 a 12 letras, números ou _');
    if (u.clan === name) return;
    if (Object.values(db.users).filter(x => x.clan === name).length >= 20) return toast(ws, 'Clã cheio (20)');
    u.clan = name; u.week = { id: week(), pts: 0 }; mark(ws.key); sendMe(ws.key);
  },
  leaveClan(ws) { const u = get(ws.key); delete u.clan; delete u.week; mark(ws.key); sendMe(ws.key); },
  t2(ws) { queueTeam(ws, 't2'); },
  t3(ws) { queueTeam(ws, 't3'); },
  ranked(ws) {
    if (ws.party) return toast(ws, 'Saia do grupo para jogar ranqueado');
    leave(ws);
    rankedQueue = rankedQueue.filter(w => w.readyState === 1 && w.key);
    const me = get(ws.key).elo;
    rankedQueue.sort((a, b) => Math.abs(get(a.key).elo - me) - Math.abs(get(b.key).elo - me));
    const other = rankedQueue.shift();
    if (!other) { rankedQueue.push(ws); return send(ws, { t: 'queue', text: 'Procurando oponente…' }); }
    const room = createRoom('ranked');
    join(other, room); join(ws, room);
  },
  leave(ws) {
    const queued = [rankedQueue, ...teamQueue.t2, ...teamQueue.t3].some(g => g.includes(ws));
    leave(ws); send(ws, { t: 'left' });
    if (queued) (ws.party || []).forEach(w => w !== ws && send(w, { t: 'left' }));
  },
  leaveParty(ws) { leaveParty(ws); },
  openBox(ws) {
    const u = get(ws.key);
    if (u.boxes > 0) u.boxes--;
    else if (u.coins >= BOX_PRICE) u.coins -= BOX_PRICE;
    else return toast(ws, 'Moedas insuficientes');
    let roll = crypto.randomInt(100), rarity = BOX[0];
    for (const b of BOX) { if (roll < b[1]) { rarity = b; break; } roll -= b[1]; }
    const skin = rarity[2][crypto.randomInt(rarity[2].length)], dup = u.skins.includes(skin);
    if (dup) u.coins += 50; else u.skins.push(skin);
    mark(ws.key);
    send(ws, { t: 'box', skin, rarity: rarity[0], dup });
    sendMe(ws.key);
  },
  ping(ws, m) { send(ws, { t: 'pong', c: Number(m.c) || 0 }); },
  input(ws, m) {
    const p = ws.player;
    if (!p) return;
    let x = Number(m.x) || 0, z = Number(m.z) || 0;
    const l = Math.hypot(x, z);
    if (l > 1) { x /= l; z /= l; }
    p.ix = x; p.iz = z;
  },
  skill(ws, m) {
    const p = ws.player;
    if (p && p.alive && ws.room.wait <= 0) useSkill(ws.room, p, m.s);
  },
  emote(ws, m) {
    const p = ws.player;
    if (p && EMOTES.includes(m.e)) { p.emote = m.e; p.emoteUntil = Date.now() + 2500; }
  },
  skin(ws, m) {
    const u = get(ws.key), s = String(m.id);
    if (!Object.prototype.hasOwnProperty.call(SKINS, s)) return;
    if (!u.skins.includes(s)) {
      if (SKINS[s] == null) return toast(ws, 'Essa skin sai em caixas ou no passe');
      if (u.coins < SKINS[s]) return toast(ws, 'Moedas insuficientes');
      u.coins -= SKINS[s]; u.skins.push(s);
    }
    u.skin = s; mark(ws.key); sendMe(ws.key);
  },
  addFriend(ws, m) {
    const k = String(m.name || '').trim().toLowerCase(), other = get(k), u = get(ws.key);
    if (!other || k === ws.key) return toast(ws, 'Jogador nao encontrado');
    if (u.friends.includes(k)) return toast(ws, 'Voces ja sao amigos');
    if (u.requests.includes(k)) return handlers.answer(ws, { name: k, ok: true });
    if (!other.requests.includes(ws.key) && other.requests.length < 50) other.requests.push(ws.key);
    mark(k); sendMe(k); toast(ws, 'Pedido enviado');
  },
  answer(ws, m) {
    const k = String(m.name || '').toLowerCase(), u = get(ws.key);
    if (!u.requests.includes(k)) return;
    u.requests = u.requests.filter(x => x !== k);
    if (m.ok) {
      const o = get(k);
      o.requests = o.requests.filter(x => x !== ws.key);
      if (!u.friends.includes(k)) u.friends.push(k);
      if (!o.friends.includes(ws.key)) o.friends.push(ws.key);
    }
    mark(ws.key); mark(k); sendMe(ws.key); sendMe(k);
  },
  removeFriend(ws, m) {
    const k = String(m.name || '').toLowerCase(), u = get(ws.key);
    if (!u.friends.includes(k)) return;
    u.friends = u.friends.filter(x => x !== k);
    get(k).friends = get(k).friends.filter(x => x !== ws.key);
    mark(ws.key); mark(k); sendMe(ws.key); sendMe(k);
  },
  invite(ws, m) {
    const k = String(m.name || '').toLowerCase(), o = online.get(k), kind = m.kind === 'party' ? 'party' : 'duel';
    if (!get(ws.key).friends.includes(k) || !o) return toast(ws, 'Amigo offline');
    if (o.room) return toast(ws, 'Seu amigo está em partida');
    if (kind === 'party' && ws.party && ws.party[0] !== ws) return toast(ws, 'Só o líder convida');
    if (kind === 'party' && partyOf(ws).length >= 3) return toast(ws, 'Grupo cheio (3)');
    ws.invited = { key: k, kind };
    send(o, { t: 'invite', from: get(ws.key).name, kind });
    toast(ws, 'Convite enviado');
  },
  accept(ws, m) {
    const host = online.get(String(m.from || '').toLowerCase()), inv = host?.invited;
    if (!inv || inv.key !== ws.key || host.room) return toast(ws, 'Convite expirou');
    host.invited = null;
    if (inv.kind === 'party') {
      if (partyOf(host).length >= 3 || host.party?.includes(ws)) return toast(ws, 'Grupo cheio');
      leave(ws); leaveParty(ws); unqueue(host);
      host.party ||= [host];
      host.party.push(ws); ws.party = host.party;
      send(ws, { t: 'left' });
      host.party.forEach(w => sendMe(w.key));
      return;
    }
    const room = createRoom('duel');
    join(host, room); join(ws, room);
  }
};

/* ---------- http ---------- */
const three = path.join(path.dirname(require.resolve('three')), 'three.module.js');
const files = {
  '/': ['public/index.html', 'text/html'],
  '/game.js': ['public/game.js', 'text/javascript'],
  '/style.css': ['public/style.css', 'text/css'],
  '/three.js': [three, 'text/javascript']
};
const server = http.createServer((req, res) => {
  const f = files[req.url.split('?')[0]];
  if (!f) { res.writeHead(404); return res.end('404'); }
  res.writeHead(200, { 'content-type': f[1] + '; charset=utf-8', 'x-content-type-options': 'nosniff' });
  fs.createReadStream(path.resolve(__dirname, f[0])).pipe(res);
});

const wss = new WebSocketServer({ server, maxPayload: 2048 });
wss.on('connection', (ws, req) => {
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress).split(',').pop().trim();
  ws.alive = true;
  ws.on('pong', () => { ws.alive = true; });
  ws.on('message', raw => {
    try {
      const m = JSON.parse(raw);
      if (!m || !Object.prototype.hasOwnProperty.call(handlers, m.t)) return;
      const auth = m.t === 'login' || m.t === 'register';
      if (auth) {
        const n = (attempts.get(ip) || 0) + 1;
        attempts.set(ip, n);
        if (n > 15) return toast(ws, 'Muitas tentativas, espere 1 minuto');
      } else if (m.t !== 'resume' && !ws.key) return;
      handlers[m.t](ws, m);
    } catch (e) { console.error(e.message); }
  });
  ws.on('close', () => {
    const k = ws.key;
    if (!k || online.get(k) !== ws) return;
    leave(ws);
    leaveParty(ws);
    online.delete(k);
    notifyFriends(k);
  });
});
setInterval(() => wss.clients.forEach(ws => { if (!ws.alive) return ws.terminate(); ws.alive = false; ws.ping(); }), 15000);

server.once('listening', () => {
  const url = 'http://localhost:' + PORT;
  console.log('xverdes aberto em ' + url);
  if (!process.pkg) return;
  for (const n of Object.values(require('os').networkInterfaces()).flat())
    if (n.family === 'IPv4' && !n.internal) console.log('Na mesma rede Wi-Fi, os amigos abrem: http://' + n.address + ':' + PORT);
  console.log('Deixe esta janela aberta enquanto joga.');
  if (process.platform === 'win32') require('child_process').exec('start "" ' + url);
});
// se a porta estiver ocupada, o executavel tenta a proxima
let tries = 0;
server.on('error', e => {
  if (e.code === 'EADDRINUSE' && process.pkg && tries++ < 10) return server.listen(++PORT);
  throw e;
});
wss.on('error', () => {}); // o erro ja e tratado em server.on('error')
load().then(() => {
  setInterval(loop, TICK * 1000);
  server.listen(PORT);
}).catch(e => { throw e; });

