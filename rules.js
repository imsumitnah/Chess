// Chess rules shared by the server and the browser.
(function (root) {
  const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
  const FILES = 'abcdefgh';
  const KNIGHT = [[1,2],[2,1],[2,-1],[1,-2],[-1,-2],[-2,-1],[-2,1],[-1,2]];
  const DIAG = [[1,1],[1,-1],[-1,1],[-1,-1]];
  const LINE = [[1,0],[-1,0],[0,1],[0,-1]];
  const name = i => FILES[i % 8] + (8 - Math.floor(i / 8));
  const colorOf = p => p === p.toUpperCase() ? 'w' : 'b';
  const on = (r, c) => r >= 0 && r < 8 && c >= 0 && c < 8;

  function parse(fen) {
    const [rows, turn, castle, ep, half, full] = fen.split(' ');
    const board = [];
    for (const ch of rows.replace(/\//g, '')) {
      if (ch >= '1' && ch <= '8') for (let i = 0; i < +ch; i++) board.push('');
      else board.push(ch);
    }
    return { board, turn, castle: castle === '-' ? '' : castle, ep, half: +half, full: +full };
  }

  function toFen(s) {
    const rows = [];
    for (let r = 0; r < 8; r++) {
      let row = '', n = 0;
      for (let c = 0; c < 8; c++) {
        const p = s.board[r * 8 + c];
        if (!p) n++; else { row += (n || '') + p; n = 0; }
      }
      rows.push(row + (n || ''));
    }
    return [rows.join('/'), s.turn, s.castle || '-', s.ep, s.half, s.full].join(' ');
  }

  // Is square i attacked by color "by"?
  function attacked(b, i, by) {
    const r = Math.floor(i / 8), c = i % 8;
    const is = (rr, cc, types) => {
      if (!on(rr, cc)) return false;
      const p = b[rr * 8 + cc];
      return !!p && colorOf(p) === by && types.includes(p.toLowerCase());
    };
    const pr = by === 'w' ? r + 1 : r - 1;
    if (is(pr, c - 1, 'p') || is(pr, c + 1, 'p')) return true;
    if (KNIGHT.some(([y, x]) => is(r + y, c + x, 'n'))) return true;
    if (DIAG.concat(LINE).some(([y, x]) => is(r + y, c + x, 'k'))) return true;
    for (const [dirs, types] of [[DIAG, 'bq'], [LINE, 'rq']]) {
      for (const [y, x] of dirs) {
        let rr = r + y, cc = c + x;
        while (on(rr, cc)) {
          if (b[rr * 8 + cc]) { if (is(rr, cc, types)) return true; break; }
          rr += y; cc += x;
        }
      }
    }
    return false;
  }

  function inCheck(s, color) {
    const k = s.board.indexOf(color === 'w' ? 'K' : 'k');
    return attacked(s.board, k, color === 'w' ? 'b' : 'w');
  }

  function pseudo(s) {
    const out = [], b = s.board, me = s.turn, them = me === 'w' ? 'b' : 'w';
    for (let i = 0; i < 64; i++) {
      const p = b[i];
      if (!p || colorOf(p) !== me) continue;
      const t = p.toLowerCase(), r = Math.floor(i / 8), c = i % 8;
      const add = (to, extra) => out.push(Object.assign({ from: i, to }, extra));
      if (t === 'p') {
        const d = me === 'w' ? -1 : 1, start = me === 'w' ? 6 : 1, last = me === 'w' ? 0 : 7;
        const push = (to, extra) => {
          if (Math.floor(to / 8) === last) for (const promo of 'qrbn') add(to, Object.assign({ promo }, extra));
          else add(to, extra);
        };
        const one = i + 8 * d;
        if (on(r + d, c) && !b[one]) {
          push(one);
          if (r === start && !b[one + 8 * d]) add(one + 8 * d, { double: true });
        }
        for (const x of [-1, 1]) {
          if (!on(r + d, c + x)) continue;
          const to = (r + d) * 8 + c + x;
          if (b[to] && colorOf(b[to]) === them) push(to);
          else if (name(to) === s.ep) add(to, { enPassant: true });
        }
        continue;
      }
      const dirs = t === 'n' ? KNIGHT : t === 'b' ? DIAG : t === 'r' ? LINE : DIAG.concat(LINE);
      const slides = t === 'b' || t === 'r' || t === 'q';
      for (const [y, x] of dirs) {
        let rr = r + y, cc = c + x;
        while (on(rr, cc)) {
          const to = rr * 8 + cc;
          if (b[to] && colorOf(b[to]) === me) break;
          add(to);
          if (b[to] || !slides) break;
          rr += y; cc += x;
        }
      }
      const home = me === 'w' ? 60 : 4;
      if (t === 'k' && i === home && !inCheck(s, me)) {
        const rook = me === 'w' ? 'R' : 'r';
        if (s.castle.includes(me === 'w' ? 'K' : 'k') && b[i + 3] === rook &&
            !b[i + 1] && !b[i + 2] && !attacked(b, i + 1, them)) add(i + 2, { castle: 'K' });
        if (s.castle.includes(me === 'w' ? 'Q' : 'q') && b[i - 4] === rook &&
            !b[i - 1] && !b[i - 2] && !b[i - 3] && !attacked(b, i - 1, them)) add(i - 2, { castle: 'Q' });
      }
    }
    return out;
  }

  function apply(s, m) {
    const b = s.board.slice();
    let p = b[m.from];
    const capture = !!b[m.to] || !!m.enPassant;
    const pawn = p.toLowerCase() === 'p';
    b[m.from] = '';
    if (m.enPassant) b[m.to + (s.turn === 'w' ? 8 : -8)] = '';
    if (m.promo) p = s.turn === 'w' ? m.promo.toUpperCase() : m.promo;
    b[m.to] = p;
    if (m.castle === 'K') { b[m.to - 1] = b[m.to + 1]; b[m.to + 1] = ''; }
    if (m.castle === 'Q') { b[m.to + 1] = b[m.to - 2]; b[m.to - 2] = ''; }
    let castle = s.castle;
    const lose = { 60: 'KQ', 63: 'K', 56: 'Q', 4: 'kq', 7: 'k', 0: 'q' };
    for (const sq of [m.from, m.to]) for (const f of lose[sq] || '') castle = castle.replace(f, '');
    return {
      board: b, castle,
      turn: s.turn === 'w' ? 'b' : 'w',
      ep: m.double ? name((m.from + m.to) / 2) : '-',
      half: pawn || capture ? 0 : s.half + 1,
      full: s.full + (s.turn === 'b' ? 1 : 0)
    };
  }

  const legal = s => pseudo(s).filter(m => !inCheck(apply(s, m), s.turn));

  // Readable move notation such as Nf3, exd5, O-O, e8=Q+
  function san(s, m) {
    const next = apply(s, m);
    let text;
    if (m.castle) text = m.castle === 'K' ? 'O-O' : 'O-O-O';
    else {
      const t = s.board[m.from].toUpperCase();
      const capture = !!s.board[m.to] || !!m.enPassant;
      if (t === 'P') text = (capture ? name(m.from)[0] + 'x' : '') + name(m.to) + (m.promo ? '=' + m.promo.toUpperCase() : '');
      else {
        const rivals = legal(s).filter(o => o.to === m.to && o.from !== m.from && s.board[o.from] === s.board[m.from]);
        let which = '';
        if (rivals.length) {
          const from = name(m.from);
          if (rivals.every(o => name(o.from)[0] !== from[0])) which = from[0];
          else if (rivals.every(o => name(o.from)[1] !== from[1])) which = from[1];
          else which = from;
        }
        text = t + which + (capture ? 'x' : '') + name(m.to);
      }
    }
    if (inCheck(next, next.turn)) text += legal(next).length ? '+' : '#';
    return text;
  }

  // Positions that count as "the same" for threefold repetition.
  function positionKey(s) {
    const epUsable = s.ep !== '-' && legal(s).some(m => m.enPassant);
    return toFen(Object.assign({}, s, { ep: epUsable ? s.ep : '-' })).split(' ').slice(0, 4).join(' ');
  }

  function insufficient(b) {
    const rest = [];
    for (let i = 0; i < 64; i++) if (b[i] && b[i].toLowerCase() !== 'k') rest.push({ t: b[i].toLowerCase(), shade: (Math.floor(i / 8) + i % 8) % 2 });
    if (!rest.length) return true;
    if (rest.length === 1 && 'bn'.includes(rest[0].t)) return true;
    return rest.every(x => x.t === 'b' && x.shade === rest[0].shade);
  }

  const api = { START, parse, toFen, name, colorOf, inCheck, legal, apply, san, positionKey, insufficient };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Rules = api;
})(this);
