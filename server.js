// Live chess server. Uses only Node.js built-ins, so there is nothing to install.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const R = require('./rules.js');

const PORT = process.env.PORT || 3000;
const FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/rules.js': ['rules.js', 'text/javascript; charset=utf-8']
};
const rooms = new Map();
const MAX_ROOMS = 500;

const FIRST_MOVE_MS = 30000;
const other = c => c === 'w' ? 'b' : 'w';
const both = room => !!(room.players.w && room.players.b);

function newGame(room) {
  clearTimeout(room.timer);
  const state = R.parse(R.START);
  const ms = room.tc.base * 60000;
  Object.assign(room, {
    state, moves: [], history: [{ fen: R.toFen(state), last: null }],
    result: null, drawOffer: null, rematch: null,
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

// One timer per game: the first-move deadline, or the flag falling.
function arm(room) {
  clearTimeout(room.timer);
  if (room.result || !both(room)) return;
  let wait;
  if (room.moves.length < 2) wait = room.since + FIRST_MOVE_MS - Date.now();
  else if (room.tc.base) wait = timeLeft(room, room.state.turn);
  else return;
  room.timer = setTimeout(() => { if (expire(room)) broadcast(room); else arm(room); }, Math.max(0, wait) + 20);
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

function createRoom(body) {
  let code;
  do code = crypto.randomBytes(4).toString('hex').slice(0, 6).toUpperCase(); while (rooms.has(code));
  const num = (v, max) => Number.isFinite(v) ? Math.min(max, Math.max(0, Math.round(v))) : 0;
  const tc = { base: num(body.base, 180), inc: num(body.inc, 180) };
  const side = ['white', 'black'].includes(body.side) ? body.side : 'random';
  const room = { code, tc, side, players: { w: null, b: null }, clients: new Set(), touched: Date.now(), game: 1 };
  newGame(room);
  rooms.set(code, room);
  return room;
}

const colorFor = (room, token) =>
  token && room.players.w === token ? 'w' : token && room.players.b === token ? 'b' : null;

function view(room, token) {
  const online = c => [...room.clients].some(x => x.token && x.token === room.players[c]);
  return {
    room: room.code, you: colorFor(room, token), game: room.game, tc: room.tc, side: room.side,
    fen: R.toFen(room.state), moves: room.moves, history: room.history, result: room.result,
    drawOffer: room.drawOffer, rematch: room.rematch,
    clock: { w: timeLeft(room, 'w'), b: timeLeft(room, 'b'), running: clockRunning(room) ? room.state.turn : null },
    firstMove: both(room) && !room.result && room.moves.length < 2
      ? Math.max(0, room.since + FIRST_MOVE_MS - Date.now()) : null,
    joined: { w: !!room.players.w, b: !!room.players.b },
    online: { w: online('w'), b: online('b') }
  };
}

function broadcast(room) {
  room.touched = Date.now();
  for (const c of room.clients) c.res.write('data: ' + JSON.stringify(view(room, c.token)) + '\n\n');
}

function move(room, color, body) {
  if (expire(room)) broadcast(room);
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
  const key = R.positionKey(next);
  room.seen[key] = (room.seen[key] || 0) + 1;

  if (!R.legal(next).length) {
    room.result = R.inCheck(next, next.turn)
      ? { winner: color, reason: 'checkmate' }
      : { winner: null, reason: 'stalemate' };
  } else if (R.insufficient(next.board)) room.result = { winner: null, reason: 'material' };
  else if (room.seen[key] >= 3) room.result = { winner: null, reason: 'repetition' };
  else if (next.half >= 100) room.result = { winner: null, reason: 'fifty' };
  arm(room);
  return null;
}

function action(room, color, type) {
  if (expire(room)) broadcast(room);
  const foe = other(color);
  const playing = !room.result && both(room);
  if (type === 'abort' && playing && room.moves.length < 2) finish(room, { aborted: true, by: color });
  else if (type === 'resign' && playing && room.moves.length >= 2) finish(room, { winner: foe, reason: 'resign', loser: color });
  else if (type === 'draw' && playing && room.moves.length >= 2) {
    if (room.drawOffer === foe) finish(room, { winner: null, reason: 'agreement' });
    else room.drawOffer = color;
  } else if (type === 'decline' && room.drawOffer === foe) room.drawOffer = null;
  else if (type === 'moretime' && playing && room.tc.base) room.time[foe] += 15000;
  else if (type === 'rematch' && room.result) {
    if (room.rematch === foe) {
      // Both agreed: swap colours and start again.
      room.players = { w: room.players.b, b: room.players.w };
      room.game++;
      newGame(room);
    } else room.rematch = color;
  } else return 'That is not possible right now';
  arm(room);
  return null;
}

function send(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

function readBody(req, done) {
  let text = '';
  req.on('data', d => { text += d; if (text.length > 2000) req.destroy(); });
  req.on('end', () => {
    let body;
    try { body = JSON.parse(text || '{}'); } catch { body = null; }
    done(body && typeof body === 'object' ? body : {});
  });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');

  if (req.method === 'GET' && Object.hasOwn(FILES, url.pathname)) {
    const [file, type] = FILES[url.pathname];
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
    return fs.createReadStream(path.join(__dirname, file)).pipe(res);
  }

  if (req.method === 'GET' && url.pathname === '/api/ping') return send(res, 200, { ok: true });

  if (req.method === 'GET' && url.pathname === '/api/events') {
    const room = rooms.get(url.searchParams.get('room'));
    if (!room) return send(res, 404, { error: 'Game not found' });
    res.writeHead(200, {
      'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no'
    });
    const client = { res, token: url.searchParams.get('token') };
    room.clients.add(client);
    broadcast(room);
    req.on('close', () => { room.clients.delete(client); broadcast(room); });
    return;
  }

  if (req.method !== 'POST') return send(res, 404, { error: 'Not found' });

  readBody(req, body => {
    if (url.pathname === '/api/create') {
      if (rooms.size >= MAX_ROOMS) return send(res, 503, { error: 'Server is full, try later' });
      const room = createRoom(body);
      const token = crypto.randomUUID();
      const mine = room.side === 'white' ? 'w' : room.side === 'black' ? 'b' : crypto.randomInt(2) ? 'w' : 'b';
      room.players[mine] = token;
      return send(res, 200, { room: room.code, token });
    }

    const room = rooms.get(String(body.room));
    if (!room) return send(res, 404, { error: 'Game not found' });

    if (url.pathname === '/api/join') {
      let token = body.token;
      if (!colorFor(room, token)) {
        token = crypto.randomUUID();
        const free = !room.players.w ? 'w' : !room.players.b ? 'b' : null;
        if (free) { // otherwise this visitor just watches
          room.players[free] = token;
          room.since = Date.now();
          arm(room);
        }
      }
      send(res, 200, { room: room.code, token });
      return broadcast(room);
    }

    const color = colorFor(room, body.token);
    if (!color) return send(res, 403, { error: 'You are only watching this game' });
    if (url.pathname === '/api/cancel') {
      if (both(room)) return send(res, 400, { error: 'Your friend already joined' });
      for (const c of room.clients) c.res.end();
      rooms.delete(room.code);
      return send(res, 200, { ok: true });
    }
    let error = 'Not found';
    if (url.pathname === '/api/move') error = move(room, color, body);
    if (url.pathname === '/api/action') error = action(room, color, body.type);
    if (error) return send(res, 400, { error });
    send(res, 200, { ok: true });
    broadcast(room);
  });
});

// Keep connections open and clear out games nobody has touched for a day.
setInterval(() => {
  for (const [code, room] of rooms) {
    for (const c of room.clients) c.res.write(': ping\n\n');
    if (!room.clients.size && Date.now() - room.touched > 86400000) rooms.delete(code);
  }
}, 20000).unref();

server.listen(PORT, () => console.log('Chess server running on port ' + PORT));
