// 自動生成：rungle/src/board/engine.ts から tools/gen_board_engine.mjs で作る。直接書き換えない
"use strict";
// Rungly Board の決まり（盤の大きさ・タイル・置き方・点数）
// - 2人は 11×11、3〜4人は 13×13。ボーナスマスの並びとタイルの枚数・点数は Rungly 独自
// - 1回の番で、縦か横の一直線にタイルを置く。すき間をあけない。盤上のタイルとつながる
// - 最初の単語は中央の★を通り、2文字以上
// - できた単語（主な単語と、横にできる単語）はすべて辞書にあること
// - 点数：文字の点の合計（新しく置いたマスの「文字×2/×3」をかける）に、新しく置いたマスの「単語×2/×3」をかける
//   手持ちの7枚を1回で全部使うと +35
// - 白紙タイル（どの文字にもなる）は0点
// サーバー（app-server/apps/ladder/board.js）も同じ決まり。tests/board.test.ts で確かめる
Object.defineProperty(exports, "__esModule", { value: true });
exports.canSwap = exports.activeCount = exports.tileCount = exports.BINGO = exports.RACK = exports.VALUE = exports.sizeFor = exports.center = exports.bonusAt = void 0;
exports.unseen = unseen;
exports.rng = rng;
exports.newBag = newBag;
exports.newGame = newGame;
exports.score = score;
exports.play = play;
exports.pass = pass;
exports.swap = swap;
exports.leave = leave;
/** ボーナスマスの並び。d=文字×2 t=文字×3 D=単語×2 T=単語×3 *=中央（単語×2） */
const LAYOUTS = {
    11: [
        'T..t...t..T',
        '.D...d...D.',
        '..d.....d..',
        't..D...D..t',
        '....t.t....',
        '.d...*...d.',
        '....t.t....',
        't..D...D..t',
        '..d.....d..',
        '.D...d...D.',
        'T..t...t..T',
    ],
    13: [
        'T..t..D..t..T',
        '.D...t.t...D.',
        '..D...d...D..',
        't..d.....d..t',
        '....D...D....',
        '.t...t.t...t.',
        'D.d...*...d.D',
        '.t...t.t...t.',
        '....D...D....',
        't..d.....d..t',
        '..D...d...D..',
        '.D...t.t...D.',
        'T..t..D..t..T',
    ],
};
const bonusAt = (size, r, c) => LAYOUTS[size][r][c];
exports.bonusAt = bonusAt;
const center = (size) => (size - 1) / 2;
exports.center = center;
const sizeFor = (players) => (players <= 2 ? 11 : 13);
exports.sizeFor = sizeFor;
/** 文字の点（盤の大きさに関係なく同じ） */
exports.VALUE = {
    e: 1, a: 1, o: 1, i: 1, s: 1, r: 1, t: 1, n: 1, l: 1,
    d: 2, u: 2, c: 2,
    p: 3, m: 3, g: 3, h: 3, b: 3, y: 3,
    k: 4, f: 4, w: 4,
    v: 5,
    x: 7, z: 8, j: 8, q: 10,
};
/** タイルの枚数（'?' は白紙タイル） */
const COUNTS = {
    11: { e: 7, a: 5, o: 5, i: 5, s: 4, r: 4, t: 4, n: 4, l: 3, d: 3, u: 2, c: 2, p: 2, m: 2, g: 2, h: 2, b: 1, y: 1, k: 1, f: 1, w: 1, v: 1, z: 1, x: 1, j: 1, q: 1, '?': 2 },
    13: { e: 10, a: 8, o: 7, i: 7, s: 6, r: 6, t: 6, n: 5, l: 5, d: 4, u: 3, c: 3, p: 2, m: 2, g: 2, h: 2, b: 2, y: 2, k: 1, f: 2, w: 1, v: 1, z: 1, x: 1, j: 1, q: 1, '?': 2 },
};
exports.RACK = 7;
exports.BINGO = 35;
/** まだ見えていない文字（袋とほかの人の手持ち）＝ 全部 − 盤の上 − 自分の手持ち */
function unseen(b, mine) {
    const left = { ...COUNTS[b.size] };
    for (const row of b.grid)
        for (const c of row)
            if (c)
                left[c.blank ? '?' : c.ch]--;
    for (const ch of mine)
        left[ch]--;
    return left;
}
const tileCount = (size) => Object.values(COUNTS[size]).reduce((a, b) => a + b, 0);
exports.tileCount = tileCount;
/** 決まった種からの乱数（ひとり用・端末1台用。オンラインはサーバーが袋を持つ） */
function rng(seed) {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}
function newBag(size, rand) {
    const bag = [];
    for (const [ch, n] of Object.entries(COUNTS[size]))
        for (let i = 0; i < n; i++)
            bag.push(ch);
    for (let i = bag.length - 1; i > 0; i--) {
        const j = Math.floor(rand() * (i + 1));
        [bag[i], bag[j]] = [bag[j], bag[i]];
    }
    return bag;
}
function newGame(names, rand) {
    const size = (0, exports.sizeFor)(names.length);
    const bag = newBag(size, rand);
    const players = names.map((name) => ({ name, rack: bag.splice(0, exports.RACK), score: 0 }));
    return {
        size,
        grid: Array.from({ length: size }, () => Array.from({ length: size }, () => null)),
        bag, players, turn: 0, scoreless: 0, over: false, log: [],
    };
}
const at = (b, r, c) => (r < 0 || c < 0 || r >= b.size || c >= b.size ? null : b.grid[r][c]);
/** 手持ちから出せるか（白紙タイルは '?'） */
function fromRack(rack, ps) {
    const left = [...rack];
    for (const p of ps) {
        const k = left.indexOf(p.blank ? '?' : p.ch);
        if (k < 0)
            return false;
        left.splice(k, 1);
    }
    return true;
}
/** 置き方を確かめて点数を出す（盤は変えない）。isWord は辞書（小文字） */
function score(b, ps, isWord, rack) {
    if (b.over)
        return { ok: false, why: 'over' };
    if (!ps.length)
        return { ok: false, why: 'empty' };
    for (const p of ps) {
        if (p.r < 0 || p.c < 0 || p.r >= b.size || p.c >= b.size || !/^[a-z]$/.test(p.ch))
            return { ok: false, why: 'bounds' };
        if (b.grid[p.r][p.c])
            return { ok: false, why: 'taken' };
    }
    if (new Set(ps.map((p) => p.r * 100 + p.c)).size !== ps.length)
        return { ok: false, why: 'taken' };
    if (rack && !fromRack(rack, ps))
        return { ok: false, why: 'rack' };
    const rows = new Set(ps.map((p) => p.r)), cols = new Set(ps.map((p) => p.c));
    if (rows.size > 1 && cols.size > 1)
        return { ok: false, why: 'line' };
    const firstMove = b.grid.every((row) => row.every((x) => !x));
    // 一列か一行か（1枚だけのときは、つながる方向を主にする）
    let horiz = rows.size === 1 && (ps.length > 1 || !!at(b, ps[0].r, ps[0].c - 1) || !!at(b, ps[0].r, ps[0].c + 1));
    if (ps.length === 1 && !horiz && !at(b, ps[0].r - 1, ps[0].c) && !at(b, ps[0].r + 1, ps[0].c))
        horiz = true;
    const placed = new Map(ps.map((p) => [p.r * 100 + p.c, p]));
    const get = (r, c) => {
        const p = placed.get(r * 100 + c);
        if (p)
            return { ch: p.ch, blank: p.blank, isNew: true };
        const x = at(b, r, c);
        return x ? { ...x, isNew: false } : null;
    };
    // すき間がないか
    const line = horiz ? ps.map((p) => p.c) : ps.map((p) => p.r);
    const fixed = horiz ? ps[0].r : ps[0].c;
    const lo = Math.min(...line), hi = Math.max(...line);
    for (let k = lo; k <= hi; k++)
        if (!(horiz ? get(fixed, k) : get(k, fixed)))
            return { ok: false, why: 'gap' };
    // 単語を読む（r,c から dr,dc の向きに、つながっている所すべて）
    const readWord = (r, c, dr, dc) => {
        while (get(r - dr, c - dc)) {
            r -= dr;
            c -= dc;
        }
        const cells = [];
        while (get(r, c)) {
            cells.push({ ...get(r, c), r, c });
            r += dr;
            c += dc;
        }
        return cells;
    };
    const words = [];
    const main = horiz ? readWord(fixed, lo, 0, 1) : readWord(lo, fixed, 1, 0);
    if (main.length >= 2)
        words.push({ cells: main });
    for (const p of ps) {
        const cross = horiz ? readWord(p.r, p.c, 1, 0) : readWord(p.r, p.c, 0, 1);
        if (cross.length >= 2)
            words.push({ cells: cross });
    }
    if (firstMove) {
        const m = (0, exports.center)(b.size);
        if (!ps.some((p) => p.r === m && p.c === m))
            return { ok: false, why: 'center' };
        if (main.length < 2)
            return { ok: false, why: 'short' };
    }
    else if (!words.some((w) => w.cells.some((x) => !x.isNew))) {
        return { ok: false, why: 'detached' };
    }
    if (!words.length)
        return { ok: false, why: 'short' };
    const bad = words.map((w) => w.cells.map((x) => x.ch).join('')).filter((w) => !isWord(w));
    if (bad.length)
        return { ok: false, why: 'notWord', bad };
    let total = 0;
    const out = words.map((w) => {
        let sum = 0, mult = 1;
        for (const x of w.cells) {
            let v = x.blank ? 0 : exports.VALUE[x.ch];
            if (x.isNew) {
                const bo = (0, exports.bonusAt)(b.size, x.r, x.c);
                if (bo === 'd')
                    v *= 2;
                else if (bo === 't')
                    v *= 3;
                else if (bo === 'D' || bo === '*')
                    mult *= 2;
                else if (bo === 'T')
                    mult *= 3;
            }
            sum += v;
        }
        const s = sum * mult;
        total += s;
        return { word: w.cells.map((x) => x.ch).join(''), score: s };
    });
    const bingo = ps.length === exports.RACK;
    if (bingo)
        total += exports.BINGO;
    return { ok: true, words: out, score: total, bingo };
}
/** 抜けていない人の数（オンラインで途中で抜けた人は数えない） */
const activeCount = (b) => b.players.filter((p) => !p.gone).length;
exports.activeCount = activeCount;
function nextTurn(b) {
    for (let k = 0; k < b.players.length; k++) {
        b.turn = (b.turn + 1) % b.players.length;
        if (!b.players[b.turn].gone)
            return;
    }
}
function endIfDone(b, outPlayer) {
    const n = (0, exports.activeCount)(b);
    if (outPlayer === null && n > 1 && b.scoreless < n * 2)
        return;
    // 残った手持ちの点を引く。手持ちを使い切った人は、ほかの人の残りの合計をもらう
    let rest = 0;
    b.players.forEach((p, i) => {
        if (p.gone)
            return;
        const v = p.rack.reduce((a, ch) => a + (ch === '?' ? 0 : exports.VALUE[ch]), 0);
        if (i !== outPlayer) {
            p.score -= v;
            rest += v;
        }
    });
    if (outPlayer !== null)
        b.players[outPlayer].score += rest;
    b.over = true;
}
/** 置く（成功したら盤・手持ち・袋・点数・番を進める） */
function play(b, ps, isWord) {
    const me = b.players[b.turn];
    const s = score(b, ps, isWord, me.rack);
    if (!s.ok)
        return s;
    for (const p of ps) {
        b.grid[p.r][p.c] = { ch: p.ch, blank: p.blank };
        me.rack.splice(me.rack.indexOf(p.blank ? '?' : p.ch), 1);
    }
    me.score += s.score;
    me.rack.push(...b.bag.splice(0, exports.RACK - me.rack.length));
    b.log.push({ who: b.turn, kind: 'play', words: s.words.map((w) => w.word), score: s.score, tiles: ps.length });
    b.scoreless = s.score > 0 ? 0 : b.scoreless + 1;
    const who = b.turn;
    if (!me.rack.length && !b.bag.length)
        endIfDone(b, who);
    else
        nextTurn(b);
    return s;
}
function pass(b) {
    if (b.over)
        return;
    b.log.push({ who: b.turn, kind: 'pass' });
    b.scoreless++;
    endIfDone(b, null);
    if (!b.over)
        nextTurn(b);
}
/** 交換できるのは、袋に7枚以上あるとき */
const canSwap = (b) => !b.over && b.bag.length >= exports.RACK;
exports.canSwap = canSwap;
function swap(b, tiles, rand) {
    const me = b.players[b.turn];
    if (!(0, exports.canSwap)(b) || !tiles.length)
        return false;
    const left = [...me.rack];
    for (const t of tiles) {
        const k = left.indexOf(t);
        if (k < 0)
            return false;
        left.splice(k, 1);
    }
    const drawn = b.bag.splice(0, tiles.length);
    b.bag.push(...tiles);
    for (let i = b.bag.length - 1; i > 0; i--) {
        const j = Math.floor(rand() * (i + 1));
        [b.bag[i], b.bag[j]] = [b.bag[j], b.bag[i]];
    }
    me.rack = [...left, ...drawn];
    b.log.push({ who: b.turn, kind: 'swap', n: tiles.length });
    b.scoreless++;
    endIfDone(b, null);
    if (!b.over)
        nextTurn(b);
    return true;
}
/** オンライン：途中で抜ける。手持ちは袋に戻し、その人の番は飛ばす。残りが1人になったら終わり */
function leave(b, who, rand) {
    const p = b.players[who];
    if (b.over || !p || p.gone)
        return;
    p.gone = true;
    b.bag.push(...p.rack);
    p.rack = [];
    for (let i = b.bag.length - 1; i > 0; i--) {
        const j = Math.floor(rand() * (i + 1));
        [b.bag[i], b.bag[j]] = [b.bag[j], b.bag[i]];
    }
    b.log.push({ who, kind: 'leave' });
    b.scoreless = 0;
    if ((0, exports.activeCount)(b) <= 1) {
        endIfDone(b, null);
        return;
    }
    if (b.turn === who)
        nextTurn(b);
}
