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

function newGame(room) {
  const state = R.parse(R.START);
  Object.assign(room, {
    state, moves: [], last: null, result: null, drawOffer: null, rematch: null,
    seen: { [R.positionKey(state)]: 1 }
  });
}

function createRoom() {
  let code;
  do code = crypto.randomBytes(4).toString('hex').slice(0, 6).toUpperCase(); while (rooms.has(code));
  const room = { code, players: { w: null, b: null }, clients: new Set(), touched: Date.now(), game: 1 };
  newGame(room);
  rooms.set(code, room);
  return room;
}

const colorFor = (room, token) =>
  token && room.players.w === token ? 'w' : token && room.players.b === token ? 'b' : null;

function view(room, token) {
  const online = c => [...room.clients].some(x => x.token && x.token === room.players[c]);
  return {
    room: room.code, you: colorFor(room, token), game: room.game,
    fen: R.toFen(room.state), moves: room.moves, last: room.last, result: room.result,
    drawOffer: room.drawOffer, rematch: room.rematch,
    joined: { w: !!room.players.w, b: !!room.players.b },
    online: { w: online('w'), b: online('b') }
  };
}

function broadcast(room) {
  room.touched = Date.now();
  for (const c of room.clients) c.res.write('data: ' + JSON.stringify(view(room, c.token)) + '\n\n');
}

function move(room, color, body) {
  if (room.result) return 'The game is over';
  if (!room.players.w || !room.players.b) return 'Waiting for your friend to join';
  const s = room.state;
  if (s.turn !== color) return 'Not your turn';
  const m = R.legal(s).find(x => R.name(x.from) === body.from && R.name(x.to) === body.to &&
    (!x.promo || x.promo === body.promo));
  if (!m) return 'Illegal move';
  room.moves.push(R.san(s, m));
  const next = room.state = R.apply(s, m);
  room.last = [body.from, body.to];
  if (room.drawOffer !== color) room.drawOffer = null;
  const key = R.positionKey(next);
  room.seen[key] = (room.seen[key] || 0) + 1;

  if (!R.legal(next).length) {
    room.result = R.inCheck(next, next.turn)
      ? { winner: color, reason: 'checkmate' }
      : { winner: null, reason: 'stalemate' };
  } else if (R.insufficient(next.board)) room.result = { winner: null, reason: 'not enough pieces to mate' };
  else if (room.seen[key] >= 3) room.result = { winner: null, reason: 'threefold repetition' };
  else if (next.half >= 100) room.result = { winner: null, reason: 'fifty-move rule' };
  return null;
}

function action(room, color, type) {
  const other = color === 'w' ? 'b' : 'w';
  const playing = !room.result && room.players.w && room.players.b;
  if (type === 'resign' && playing) room.result = { winner: other, reason: 'resignation' };
  else if (type === 'draw' && playing) {
    if (room.drawOffer === other) room.result = { winner: null, reason: 'agreement' };
    else room.drawOffer = color;
  } else if (type === 'decline' && room.drawOffer === other) room.drawOffer = null;
  else if (type === 'rematch' && room.result) {
    if (room.rematch === other) {
      // Both agreed: swap colours and start again.
      room.players = { w: room.players.b, b: room.players.w };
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
      const room = createRoom();
      const token = crypto.randomUUID();
      room.players[Math.random() < 0.5 ? 'w' : 'b'] = token;
      return send(res, 200, { room: room.code, token });
    }

    const room = rooms.get(String(body.room));
    if (!room) return send(res, 404, { error: 'Game not found' });

    if (url.pathname === '/api/join') {
      let token = body.token;
      if (!colorFor(room, token)) {
        token = crypto.randomUUID();
        const free = !room.players.w ? 'w' : !room.players.b ? 'b' : null;
        if (free) room.players[free] = token; // otherwise this visitor just watches
      }
      send(res, 200, { room: room.code, token });
      return broadcast(room);
    }

    const color = colorFor(room, body.token);
    if (!color) return send(res, 403, { error: 'You are only watching this game' });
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
