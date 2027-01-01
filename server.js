// Live chess server for Vercel. Games are kept in Upstash Redis. No packages to install.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const R = require('./rules.js');

const PORT = process.env.PORT || 3000;
// Read at startup so Vercel includes these files in the deployment.
const PAGE = fs.readFileSync(path.join(__dirname, 'index.html'));
const RULES = fs.readFileSync(path.join(__dirname, 'rules.js'));
const FILES = {
  '/': [PAGE, 'text/html; charset=utf-8'],
  '/rules.js': [RULES, 'text/javascript; charset=utf-8']
};

const REDIS_URL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const REDIS_TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
const KEEP_SECONDS = 86400;

async function redis(...command) {
  const res = await fetch(REDIS_URL, {
    method: 'POST', headers: { Authorization: 'Bearer ' + REDIS_TOKEN }, body: JSON.stringify(command)
  });
  const data = await res.json();
  if (data.error) throw new Error(data.error);
  return data.result;
}

// Saves only if nobody else saved since we loaded, so two requests can't overwrite each other.
const SAVE = "local c=redis.call('GET',KEYS[1]) if not c or cjson.decode(c).rev~=tonumber(ARGV[1]) then return 0 end " +
  "redis.call('SET',KEYS[1],ARGV[2],'EX',ARGV[3]) return 1";

// Without a database (testing on your own machine) games stay in memory.
const memory = new Map();
const store = REDIS_URL ? {
  load: code => redis('GET', 'chess:' + code),
  add: (code, text) => redis('SET', 'chess:' + code, text, 'EX', KEEP_SECONDS, 'NX'),
  save: (code, rev, text) => redis('EVAL', SAVE, 1, 'chess:' + code, rev, text, KEEP_SECONDS),
  remove: code => redis('DEL', 'chess:' + code)
} : {
  load: async code => memory.get(code) || null,
  add: async (code, text) => memory.has(code) ? null : (memory.set(code, text), 'OK'),
  save: async (code, rev, text) => memory.has(code) && JSON.parse(memory.get(code)).rev === rev ? (memory.set(code, text), 1) : 0,
  remove: async code => memory.delete(code)
};

const FIRST_MOVE_MS = 30000;
const other = c => c === 'w' ? 'b' : 'w';
const both = room => !!(room.players.w && room.players.b);

function newGame(room) {
  const state = R.parse(R.START);
  const ms = room.tc.base * 60000;
  Object.assign(room, {
    state, moves: [], history: [{ fen: R.toFen(state), last: null }],
    result: null, drawOffer: null, rematch: null, takeback: null,
    time: { w: ms, b: ms }, since: Date.now(),
    seen: { [R.positionKey(state)]: 1 }
  });
}

// Clocks start once both sides have made their first move.
const clockRunning = room => room.tc.base > 0 && !room.result && room.moves.length >= 2;

function timeLeft(room, color) {
  const used = clockRunning(room) && room.state.turn === color ? Date.now() - room.since : 0;
  return Math.max(0, room.time[color] - used);
}

function expire(room) {
  if (room.result || !both(room)) return false;
  if (room.moves.length < 2) {
    if (Date.now() < room.since + FIRST_MOVE_MS) return false;
    room.result = { aborted: true, by: null };
    return true;
  }
  const loser = room.state.turn;
  if (!room.tc.base || timeLeft(room, loser) > 0) return false;
  room.time[loser] = 0;
  // A side with only a king, or a king and one minor piece, cannot win on time.
  const rest = room.state.board.filter(p => p && R.colorOf(p) === other(loser) && p.toLowerCase() !== 'k');
  const cannotMate = !rest.length || (rest.length === 1 && 'bn'.includes(rest[0].toLowerCase()));
  room.result = { winner: cannotMate ? null : other(loser), reason: 'timeout', loser };
  return true;
}

function finish(room, result) {
  if (clockRunning(room)) room.time[room.state.turn] = timeLeft(room, room.state.turn);
  room.result = result;
}

async function createRoom(body) {
  const num = (v, max) => Number.isFinite(v) ? Math.min(max, Math.max(0, Math.round(v))) : 0;
  const tc = { base: num(body.base, 180), inc: num(body.inc, 180) };
  const side = ['white', 'black'].includes(body.side) ? body.side : 'random';
  const room = { rev: 1, tc, side, players: { w: null, b: null }, ping: { w: 0, b: 0 }, game: 1 };
  newGame(room);
  const token = crypto.randomUUID();
  const mine = side === 'white' ? 'w' : side === 'black' ? 'b' : crypto.randomInt(2) ? 'w' : 'b';
  room.players[mine] = token;
  room.names = { [mine]: cleanName(body.name) };
  do room.code = crypto.randomBytes(4).toString('hex').slice(0, 6).toUpperCase();
  while (!await store.add(room.code, JSON.stringify(room)));
  return { room: room.code, token };
}

const colorFor = (room, token) =>
  token && room.players.w === token ? 'w' : token && room.players.b === token ? 'b' : null;

const cleanName = n => typeof n === 'string' ? n.replace(/[\u0000-\u001f]/g, '').trim().slice(0, 20) : '';

function view(room, token) {
  const online = c => Date.now() - room.ping[c] < 25000;
  return {
    rev: room.rev, room: room.code, you: colorFor(room, token), game: room.game, tc: room.tc, side: room.side,
    fen: R.toFen(room.state), moves: room.moves, history: room.history, result: room.result,
    chat: colorFor(room, token) ? room.chat || [] : [],
    names: room.names || {}, drawOffer: room.drawOffer, rematch: room.rematch, takeback: room.takeback || null,
    clock: { w: timeLeft(room, 'w'), b: timeLeft(room, 'b'), running: clockRunning(room) ? room.state.turn : null },
    firstMove: both(room) && !room.result && room.moves.length < 2
      ? Math.max(0, room.since + FIRST_MOVE_MS - Date.now()) : null,
    joined: { w: !!room.players.w, b: !!room.players.b },
    online: { w: online('w'), b: online('b') }
  };
}

function move(room, color, body) {
  expire(room);
  if (room.result) return 'The game is over';
  if (!both(room)) return 'Waiting for your friend to join';
  const s = room.state;
  if (s.turn !== color) return 'Not your turn';
  const m = R.legal(s).find(x => R.name(x.from) === body.from && R.name(x.to) === body.to &&
    (!x.promo || x.promo === body.promo));
  if (!m) return 'Illegal move';
  if (clockRunning(room)) room.time[color] = timeLeft(room, color) + room.tc.inc * 1000;
  room.moves.push(R.san(s, m));
  const next = room.state = R.apply(s, m);
  room.since = Date.now();
  room.history.push({ fen: R.toFen(next), last: [body.from, body.to] });
  if (room.drawOffer !== color) room.drawOffer = null;
  room.takeback = null;
  const key = R.positionKey(next);
  room.seen[key] = (room.seen[key] || 0) + 1;

  if (!R.legal(next).length) {
    room.result = R.inCheck(next, next.turn)
      ? { winner: color, reason: 'checkmate' }
      : { winner: null, reason: 'stalemate' };
  } else if (R.insufficient(next.board)) room.result = { winner: null, reason: 'material' };
  else if (room.seen[key] >= 3) room.result = { winner: null, reason: 'repetition' };
  else if (next.half >= 100) room.result = { winner: null, reason: 'fifty' };
  return null;
}

// Go back to the last position where "color" was to move.
const turnAt = (room, i) => room.history[i].fen.split(' ')[1];
function takebackIndex(room, color) {
  for (let i = room.moves.length - 1; i >= 0; i--) if (turnAt(room, i) === color) return i;
  return -1;
}

function rewind(room, i) {
  if (clockRunning(room)) room.time[room.state.turn] = timeLeft(room, room.state.turn);
  room.history = room.history.slice(0, i + 1);
  room.moves = room.moves.slice(0, i);
  room.state = R.parse(room.history[i].fen);
  room.seen = {};
  for (const h of room.history) { const key = R.positionKey(R.parse(h.fen)); room.seen[key] = (room.seen[key] || 0) + 1; }
  room.since = Date.now();
  room.takeback = room.drawOffer = null;
}

// Only the two players can write and read messages. The last 30 are kept.
function say(room, color, text) {
  const clean = typeof text === 'string' ? text.replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 120) : '';
  if (!clean) return 'Write a message first';
  if (!both(room)) return 'Waiting for your friend to join';
  const chat = room.chat || [];
  room.chatN = (room.chatN || 0) + 1;
  room.chat = chat.concat({ n: room.chatN, c: color, text: clean }).slice(-30);
  return null;
}

function action(room, color, type) {
  expire(room);
  const foe = other(color);
  const playing = !room.result && both(room);
  if (type === 'abort' && playing && room.moves.length < 2) finish(room, { aborted: true, by: color });
  else if (type === 'resign' && playing && room.moves.length >= 2) finish(room, { winner: foe, reason: 'resign', loser: color });
  else if (type === 'draw' && playing && room.moves.length >= 2) {
    if (room.drawOffer === foe) finish(room, { winner: null, reason: 'agreement' });
    else room.drawOffer = color;
  } else if (type === 'decline' && room.drawOffer === foe) room.drawOffer = null;
  else if (type === 'takeback' && playing && room.takeback === foe) rewind(room, takebackIndex(room, foe));
  else if (type === 'takeback' && playing && takebackIndex(room, color) >= 0) room.takeback = color;
  else if (type === 'untake' && room.takeback === foe) room.takeback = null;
  else if (type === 'moretime' && playing && room.tc.base) room.time[foe] += 15000;
  else if (type === 'rematch' && room.result) {
    if (room.rematch === foe) {
      // Both agreed: swap colours and start again.
      room.players = { w: room.players.b, b: room.players.w };
      room.names = { w: room.names?.b, b: room.names?.w };
      room.chat = (room.chat || []).map(m => ({ ...m, c: other(m.c) }));
      room.game++;
      newGame(room);
    } else room.rematch = color;
  } else return 'That is not possible right now';
  return null;
}

function send(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

function readBody(req) {
  return new Promise(done => {
    let text = '';
    req.on('data', d => { text += d; if (text.length > 2000) req.destroy(); });
    req.on('end', () => {
      let body;
      try { body = JSON.parse(text || '{}'); } catch { body = null; }
      done(body && typeof body === 'object' ? body : {});
    });
  });
}

// Load a game, change it, save it. Retries if someone else saved in between.
async function withRoom(code, change) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const text = await store.load(code);
    if (!text) return [404, { error: 'Game not found' }];
    const room = JSON.parse(text);
    const rev = room.rev;
    const reply = change(room);
    const { dirty } = reply;
    if (!dirty) return [reply.status, reply.data(room)];
    room.rev = rev + 1;
    if (await store.save(code, rev, JSON.stringify(room))) return [reply.status, reply.data(room)];
  }
  return [409, { error: 'Busy, try again' }];
}

const answer = (status, data, dirty) => ({ status, data: typeof data === 'function' ? data : () => data, dirty });

// The browser asks for the latest position about once a second.
function sync(room, body) {
  let dirty = expire(room);
  const color = colorFor(room, body.token);
  if (color && Date.now() - room.ping[color] > 10000) { room.ping[color] = Date.now(); dirty = true; }
  return answer(200, r => view(r, body.token), dirty);
}

function joinRoom(room, body) {
  let token = body.token, dirty = false;
  if (!colorFor(room, token)) {
    token = crypto.randomUUID();
    const free = !room.players.w ? 'w' : !room.players.b ? 'b' : null;
    if (free) { // otherwise this visitor just watches
      room.players[free] = token;
      room.names = Object.assign({}, room.names, { [free]: cleanName(body.name) });
      room.since = room.ping[free] = Date.now();
      dirty = true;
    }
  }
  // Someone who logs in after joining gets their new name shown.
  const color = colorFor(room, token), name = cleanName(body.name);
  if (color && (room.names?.[color] || '') !== name) {
    room.names = Object.assign({}, room.names, { [color]: name });
    dirty = true;
  }
  return answer(200, { room: room.code, token }, dirty);
}

function play(room, body, path) {
  const color = colorFor(room, body.token);
  if (!color) return answer(403, { error: 'You are only watching this game' });
  const timedOut = expire(room);
  const error = path === '/api/move' ? move(room, color, body) : body.type === 'say' ? say(room, color, body.text) : action(room, color, body.type);
  if (error) return answer(400, { error }, timedOut);
  return answer(200, r => view(r, body.token), true);
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://x');

  if (req.method === 'GET' && Object.hasOwn(FILES, url.pathname)) {
    const [content, type] = FILES[url.pathname];
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
    return res.end(content);
  }
  if (req.method !== 'POST') return send(res, 404, { error: 'Not found' });
  if (process.env.VERCEL && !REDIS_URL) return send(res, 500, { error: 'Database not connected yet' });

  const body = await readBody(req);
  const code = String(body.room);
  if (url.pathname === '/api/create') return send(res, 200, await createRoom(body));
  if (url.pathname === '/api/sync') return send(res, ...await withRoom(code, room => sync(room, body)));
  if (url.pathname === '/api/join') return send(res, ...await withRoom(code, room => joinRoom(room, body)));
  if (url.pathname === '/api/move' || url.pathname === '/api/action')
    return send(res, ...await withRoom(code, room => play(room, body, url.pathname)));
  if (url.pathname === '/api/cancel') {
    const text = await store.load(code);
    if (text) {
      const room = JSON.parse(text);
      if (both(room) || !colorFor(room, body.token)) return send(res, 400, { error: 'Your friend already joined' });
      await store.remove(code);
    }
    return send(res, 200, { ok: true });
  }
  send(res, 404, { error: 'Not found' });
}

const server = http.createServer((req, res) => {
  handle(req, res).catch(error => {
    console.error(error);
    if (!res.headersSent) send(res, 500, { error: 'Server error. Check the database connection.' });
  });
});

server.listen(PORT, () => console.log('Chess server running on port ' + PORT));
