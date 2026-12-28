// One correct solution per checked task, to prove that its tests can be passed.
export const solutions = {
  evaluateSheet: String.raw`
function evaluateSheet(cells) {
  const done = new Map(), active = new Set();
  const fail = (code) => { throw { code }; };
  const position = (name) => {
    const [, letters, digits] = /^([A-Z]+)(\d+)$/.exec(name);
    return [[...letters].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0), Number(digits)];
  };
  const column = (n) => (n ? column(Math.floor((n - 1) / 26)) + String.fromCharCode(65 + ((n - 1) % 26)) : "");
  const number = (v) => (typeof v === "string" ? fail("#VALUE!") : v);
  function cell(name) {
    if (!Object.hasOwn(cells, name)) return 0;
    if (!done.has(name)) {
      if (active.has(name)) fail("#CYCLE!");
      active.add(name);
      let value;
      const text = cells[name];
      if (text[0] !== "=") value = /^-?(\d+\.?\d*|\.\d+)$/.test(text) ? Number(text) : text;
      else try { value = parse(text.slice(1))(); } catch (e) { if (!e.code) throw e; value = { code: e.code }; }
      active.delete(name);
      done.set(name, value);
    }
    const value = done.get(name);
    return value?.code ? fail(value.code) : value;
  }
  function parse(text) {
    const tokens = [];
    const pattern = /\s*(?:(\d+\.?\d*|\.\d+)|([A-Z]+\d+)|([A-Z]+)|(<>|<=|>=|[-+*\/^()=<>,:]))|\s*(\S)/gy;
    for (const m of text.matchAll(pattern)) tokens.push(m[5] ? fail("#ERROR!") : m[0].trim());
    let i = 0;
    const eat = (t) => tokens[i] === t && ++i > 0;
    const need = (t) => eat(t) || fail("#ERROR!");
    const left = (next, table) => () => {
      let a = next();
      while (Object.hasOwn(table, tokens[i] ?? "")) {
        const f = table[tokens[i++]], x = a, b = next();
        a = () => { const p = number(x()); return f(p, number(b())); };
      }
      return a;
    };
    function atom() {
      const t = tokens[i++];
      if (t === "(") { const e = compare(); need(")"); return e; }
      if (/^[\d.]/.test(t ?? "")) return () => Number(t);
      if (/^[A-Z]+\d+$/.test(t ?? "")) return () => cell(t);
      if (!["SUM", "MIN", "MAX", "COUNT", "IF"].includes(t)) fail("#ERROR!");
      need("(");
      const args = [];
      do {
        if (t !== "IF" && tokens[i + 1] === ":") {
          const [[a, b], [c, d]] = [position(tokens[i]), position(tokens[i + 2])];
          i += 3;
          args.push(() => {
            const values = [];
            for (let y = b; y <= d; y++) for (let x = a; x <= c; x++) {
              const name = column(x) + y;
              if (Object.hasOwn(cells, name)) values.push(cell(name));
            }
            return values.filter((v) => typeof v === "number");
          });
        } else args.push(compare());
      } while (eat(","));
      need(")");
      if (t === "IF") {
        if (args.length !== 3) fail("#ERROR!");
        return () => (number(args[0]()) ? args[1]() : args[2]());
      }
      return () => {
        const v = args.flatMap((a) => { const r = a(); return Array.isArray(r) ? r : number(r); });
        if (t === "COUNT") return v.length;
        if (t === "SUM") return v.reduce((a, b) => a + b, 0);
        return v.length ? Math[t.toLowerCase()](...v) : 0;
      };
    }
    function power() {
      const a = atom();
      if (!eat("^")) return a;
      const b = tokens[i] === "-" ? unary() : power();
      return () => { const p = number(a()); return p ** number(b()); };
    }
    function unary() {
      if (!eat("-")) return power();
      const a = unary();
      return () => -number(a());
    }
    const product = left(unary, { "*": (a, b) => a * b, "/": (a, b) => (b === 0 ? fail("#DIV/0!") : a / b) });
    const sum = left(product, { "+": (a, b) => a + b, "-": (a, b) => a - b });
    const compare = left(sum, { "=": (a, b) => +(a === b), "<>": (a, b) => +(a !== b), "<": (a, b) => +(a < b), "<=": (a, b) => +(a <= b), ">": (a, b) => +(a > b), ">=": (a, b) => +(a >= b) });
    const whole = compare();
    return i < tokens.length ? fail("#ERROR!") : whole;
  }
  return Object.fromEntries(Object.keys(cells).map((name) => {
    try { return [name, cell(name)]; } catch (e) { if (!e.code) throw e; return [name, e.code]; }
  }));
}`,

  fullMatch: String.raw`
function fullMatch(pattern, text) {
  // Sets of positions: each part maps the places it may start to where it may end.
  let i = 0;
  const digit = (c) => c >= "0" && c <= "9";
  const kinds = {
    d: digit,
    w: (c) => digit(c) || (c >= "a" && c <= "z") || (c >= "A" && c <= "Z") || c === "_",
    s: (c) => " \t\n\r\f\v".includes(c),
  };
  const one = (test) => (from) => new Set([...from].filter((p) => p < text.length && test(text[p])).map((p) => p + 1));
  function escaped() { const c = pattern[i++]; return kinds[c] ?? ((x) => x === c); }
  function set() {
    const no = pattern[i] === "^" && ++i > 0, tests = [];
    while (pattern[i] !== "]") {
      if (pattern[i] === "\\") { i++; tests.push(escaped()); continue; }
      const a = pattern[i++];
      if (pattern[i] === "-" && pattern[i + 1] !== "]") { const b = pattern[i + 1]; i += 2; tests.push((c) => c >= a && c <= b); }
      else tests.push((c) => c === a);
    }
    i++;
    return (c) => tests.some((t) => t(c)) !== no;
  }
  function atom() {
    const c = pattern[i++];
    if (c === "(") { const e = choice(); i++; return e; }
    if (c === "[") return one(set());
    if (c === ".") return one(() => true);
    if (c === "\\") return one(escaped());
    return one((x) => x === c);
  }
  function many(part, least, most) {
    return (from) => {
      let now = from;
      for (let n = 0; n < least; n++) now = part(now);
      const all = new Set(now);
      for (let n = least; n < most && now.size; n++) {
        now = new Set([...part(now)].filter((p) => !all.has(p)));
        now.forEach((p) => all.add(p));
      }
      return all;
    };
  }
  function repeat() {
    const part = atom(), c = pattern[i];
    if (c === "*" || c === "+" || c === "?") { i++; return many(part, c === "+" ? 1 : 0, c === "?" ? 1 : Infinity); }
    if (c !== "{") return part;
    const end = pattern.indexOf("}", i), [a, b] = pattern.slice(i + 1, end).split(",");
    i = end + 1;
    return many(part, +a, b === undefined ? +a : b === "" ? Infinity : +b);
  }
  function choice() {
    const ways = [];
    do {
      const parts = [];
      while (i < pattern.length && pattern[i] !== "|" && pattern[i] !== ")") parts.push(repeat());
      ways.push((from) => parts.reduce((now, part) => part(now), from));
    } while (pattern[i] === "|" && ++i);
    return (from) => new Set(ways.flatMap((way) => [...way(from)]));
  }
  return choice()(new Set([0])).has(text.length);
}`,

  diff: String.raw`
function diff(a, b) {
  const n = a.length, m = b.length, trace = [];
  let v = new Map([[1, 0]]), d = 0;
  search: for (; ; d++) {
    const next = new Map();
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && (v.get(k - 1) ?? -1) < (v.get(k + 1) ?? -1)) ? v.get(k + 1) : v.get(k - 1) + 1;
      while (x < n && x - k < m && a[x] === b[x - k]) x++;
      next.set(k, x);
      if (x >= n && x - k >= m) { trace.push(v); break search; }
    }
    trace.push(v);
    v = next;
  }
  const out = [];
  let x = n, y = m;
  for (; d >= 0; d--) {
    const w = trace[d], k = x - y;
    const down = k === -d || (k !== d && (w.get(k - 1) ?? -1) < (w.get(k + 1) ?? -1));
    const px = d ? w.get(down ? k + 1 : k - 1) : 0, py = d ? px - (down ? k + 1 : k - 1) : 0;
    while (x > px && y > py) out.push([" ", a[--x]]), y--;
    if (d) out.push(down ? ["+", b[--y]] : ["-", a[--x]]);
  }
  out.reverse();
  const sorted = [];
  let plus = [];
  for (const item of out) {
    if (item[0] === "+") { plus.push(item); continue; }
    if (item[0] === " ") { sorted.push(...plus); plus = []; }
    sorted.push(item);
  }
  return [...sorted, ...plus];
}`,

  solveSudoku: String.raw`
function solveSudoku(grid) {
  const cells = [...grid].map((c) => (c === "." ? 0 : +c));
  const rows = Array(9).fill(0), cols = Array(9).fill(0), boxes = Array(9).fill(0), found = [];
  const box = (i) => Math.floor(i / 27) * 3 + Math.floor((i % 9) / 3);
  const flip = (i, bit) => { rows[Math.floor(i / 9)] ^= bit; cols[i % 9] ^= bit; boxes[box(i)] ^= bit; };
  const used = (i) => rows[Math.floor(i / 9)] | cols[i % 9] | boxes[box(i)];
  for (let i = 0; i < 81; i++) if (cells[i]) { if (used(i) & (1 << cells[i])) return "none"; flip(i, 1 << cells[i]); }
  const units = [];
  for (let u = 0; u < 9; u++) {
    const all = [...Array(81).keys()];
    units.push(all.filter((i) => Math.floor(i / 9) === u), all.filter((i) => i % 9 === u), all.filter((i) => box(i) === u));
  }
  function search() {
    let best = null;
    for (let i = 0; i < 81; i++) if (!cells[i]) {
      const moves = [];
      for (let d = 1; d < 10; d++) if (!(used(i) & (1 << d))) moves.push([i, d]);
      if (!best || moves.length < best.length) best = moves;
      if (!best.length) return;
    }
    if (!best) return void found.push(cells.join(""));
    if (best.length > 1) for (const unit of units) for (let d = 1; d < 10; d++) {
      if (unit.some((i) => cells[i] === d)) continue;
      const moves = unit.filter((i) => !cells[i] && !(used(i) & (1 << d))).map((i) => [i, d]);
      if (moves.length < best.length) best = moves;
      if (!best.length) return;
    }
    for (const [i, d] of best) {
      cells[i] = d; flip(i, 1 << d);
      search();
      cells[i] = 0; flip(i, 1 << d);
      if (found.length > 1) return;
    }
  }
  search();
  return found.length > 1 ? "multiple" : found[0] ?? "none";
}`,

  nextRuns: String.raw`
function nextRuns(expression, from, count) {
  const months = ["JAN","FEB","MAR","APR","MAY","JUN","JUL","AUG","SEP","OCT","NOV","DEC"];
  const days = ["SUN","MON","TUE","WED","THU","FRI","SAT"];
  const parts = expression.trim().toUpperCase().split(/\s+/);
  const field = (text, low, high, names = []) => {
    const set = new Set();
    const value = (t) => (names.includes(t) ? names.indexOf(t) + (high === 12 ? 1 : 0) : +t);
    for (const item of text.split(",")) {
      if (item === "L") { set.add("L"); continue; }
      const [span, step] = item.split("/");
      let [a, b] = span === "*" ? [low, high] : span.split("-").map(value);
      b ??= step ? high : a;
      for (let n = a; n <= b; n += +(step ?? 1)) set.add(n);
    }
    return set;
  };
  const minutes = field(parts[0], 0, 59), hours = field(parts[1], 0, 23), dom = field(parts[2], 1, 31);
  const month = field(parts[3], 1, 12, months), dow = field(parts[4], 0, 7, days);
  if (dow.has(7)) dow.add(0);
  const either = parts[2][0] !== "*" && parts[4][0] !== "*";
  const start = Date.parse(from), out = [];
  const day = new Date(from.slice(0, 10) + "T00:00:00Z");
  for (let n = 0; n < 366 * 60 && out.length < count; n++, day.setUTCDate(day.getUTCDate() + 1)) {
    if (!month.has(day.getUTCMonth() + 1)) continue;
    const last = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth() + 1, 0)).getUTCDate();
    const a = dom.has(day.getUTCDate()) || (dom.has("L") && day.getUTCDate() === last), b = dow.has(day.getUTCDay());
    if (either ? !(a || b) : !(a && b)) continue;
    n = 0;
    for (let h = 0; h < 24; h++) if (hours.has(h)) for (let m = 0; m < 60; m++) if (minutes.has(m)) {
      const time = day.getTime() + (h * 60 + m) * 60000;
      if (time > start && out.length < count) out.push(new Date(time).toISOString().replace(".000", ""));
    }
  }
  return out;
}`,

  query: String.raw`
function query(sql, tables) {
  const tokens = [...sql.matchAll(/\s*(?:('(?:[^']|'')*')|(\d+(?:\.\d+)?)|([A-Za-z_]\w*)|(<>|<=|>=|[-+*\/=<>(),.]))/gy)]
    .map(([, s, n, w, o]) => (s ? { s: s.slice(1, -1).replaceAll("''", "'") } : n ? { n: +n } : w ? { w: w.toLowerCase() } : { o }));
  let i = 0;
  const is = (t) => tokens[i] !== undefined && (tokens[i].w === t || tokens[i].o === t);
  const eat = (t) => is(t) && ++i > 0;
  const need = (t) => { if (!eat(t)) throw new Error("expected " + t + " at token " + i); };
  const words = new Set("from where group having order limit offset join left on as asc desc and or not in is between like by".split(" "));
  const list = (f) => { const all = [f()]; while (eat(",")) all.push(f()); return all; };
  const name = (v) => tokens[i++].w;
  // A context is { rows, row, alias }.
  const lift = (f) => (a, b) => (c) => { const x = a(c), y = b(c); return x === null || y === null ? null : f(x, y); };
  const table = {
    "+": lift((a, b) => a + b), "-": lift((a, b) => a - b), "*": lift((a, b) => a * b), "/": lift((a, b) => a / b),
    "=": lift((a, b) => a === b), "<>": lift((a, b) => a !== b), "<": lift((a, b) => a < b), "<=": lift((a, b) => a <= b), ">": lift((a, b) => a > b), ">=": lift((a, b) => a >= b),
  };
  const not = (a) => (c) => { const x = a(c); return x === null ? null : !x; };
  const and = (a, b) => (c) => { const x = a(c), y = b(c); return x === false || y === false ? false : x === null || y === null ? null : true; };
  const or = (a, b) => not(and(not(a), not(b)));
  const chain = (next, ops) => () => { let a = next(); while (ops.some(is)) a = table[tokens[i++].o](a, next()); return a; };
  function atom() {
    if (eat("(")) { const e = any(); need(")"); return e; }
    if (eat("-")) { const e = atom(); return table["-"](() => 0, e); }
    const t = tokens[i++];
    if (t.s !== undefined) return () => t.s;
    if (t.n !== undefined) return () => t.n;
    if (t.w === "null") return () => null;
    if (is("(")) {
      i++;
      if (t.w === "count" && eat("*")) { need(")"); return (c) => c.rows.length; }
      const distinct = eat("distinct"), arg = any();
      need(")");
      return (c) => {
        let v = c.rows.map((row) => arg({ row })).filter((x) => x !== null);
        if (distinct) v = [...new Set(v)];
        if (t.w === "count") return v.length;
        if (!v.length) return null;
        const sum = () => v.reduce((a, b) => a + b, 0);
        return t.w === "sum" ? sum() : t.w === "avg" ? sum() / v.length : v.reduce((a, b) => (t.w === "min" ? a < b : a > b) ? a : b);
      };
    }
    const column = eat(".") ? name() : null;
    return (c) => {
      if (!column && c.alias && Object.hasOwn(c.alias, t.w)) return c.alias[t.w];
      if (!c.row) return null;
      const sources = column ? [c.row[t.w]] : Object.values(c.row);
      for (const s of sources) if (s) for (const key of Object.keys(s)) if (key.toLowerCase() === (column ?? t.w)) return s[key];
      return null;
    };
  }
  const product = chain(atom, ["*", "/"]), sum = chain(product, ["+", "-"]);
  function compare() {
    const a = sum();
    if (eat("is")) { const no = eat("not"); need("null"); return (c) => (a(c) === null) !== no; }
    const no = eat("not"), wrap = no ? not : (x) => x;
    if (eat("in")) { need("("); const all = list(any); need(")"); return wrap(all.map((b) => table["="](a, b)).reduce(or)); }
    if (eat("between")) { const b = sum(); need("and"); return wrap(and(table[">="](a, b), table["<="](a, sum()))); }
    if (eat("like")) return wrap(lift((x, p) => new RegExp("^" + p.replace(/[.*+?^$()|[\]{}\\]/g, "\\$&").replaceAll("%", ".*").replaceAll("_", ".") + "$", "s").test(x))(a, sum()));
    const op = tokens[i]?.o;
    return ["=", "<>", "<", "<=", ">", ">="].includes(op) ? (i++, table[op](a, sum())) : a;
  }
  const negated = () => (eat("not") ? not(negated()) : compare());
  const both = () => { let a = negated(); while (eat("and")) a = and(a, negated()); return a; };
  const any = () => { let a = both(); while (eat("or")) a = or(a, both()); return a; };
  const source = () => {
    const key = name(), rows = tables[Object.keys(tables).find((t) => t.toLowerCase() === key)];
    const as = eat("as") || (tokens[i]?.w && !words.has(tokens[i].w));
    return { rows, as: as ? name() : key };
  };
  need("select");
  const from0 = i;
  const items = list(() => { const e = any(); return { e, as: eat("as") ? name() : null }; });
  need("from");
  const first = source();
  let rows = first.rows.map((r) => ({ [first.as]: r }));
  while (is("join") || is("left")) {
    const left = eat("left");
    need("join");
    const t = source();
    need("on");
    const on = any();
    rows = rows.flatMap((r) => {
      const hits = t.rows.map((x) => ({ ...r, [t.as]: x })).filter((row) => on({ row }) === true);
      return hits.length || !left ? hits : [{ ...r, [t.as]: null }];
    });
  }
  if (eat("where")) { const e = any(); rows = rows.filter((row) => e({ row }) === true); }
  const aggregate = tokens.some((t, k) => ["count", "sum", "avg", "min", "max"].includes(t.w) && tokens[k + 1]?.o === "(");
  let contexts;
  if (eat("group")) {
    need("by");
    const keys = list(any), groups = new Map();
    for (const row of rows) {
      const key = JSON.stringify(keys.map((k) => k({ row })));
      if (!groups.has(key)) groups.set(key, { row, rows: [] });
      groups.get(key).rows.push(row);
    }
    contexts = [...groups.values()];
  } else contexts = aggregate ? [{ row: rows[0], rows }] : rows.map((row) => ({ row }));
  if (eat("having")) { const e = any(); contexts = contexts.filter((c) => e(c) === true); }
  let out = contexts.map((c) => {
    const values = items.map(({ e }) => e(c));
    return { values, c: { ...c, alias: Object.fromEntries(items.flatMap(({ as }, k) => (as ? [[as, values[k]]] : []))) } };
  });
  if (eat("order")) {
    need("by");
    const keys = list(() => { const e = any(); const down = eat("desc"); if (!down) eat("asc"); return { e, down }; });
    out.sort((x, y) => {
      for (const { e, down } of keys) {
        const a = e(x.c), b = e(y.c);
        const order = a === b ? 0 : a === null ? -1 : b === null ? 1 : a < b ? -1 : 1;
        if (order) return down ? -order : order;
      }
      return 0;
    });
  }
  if (eat("limit")) { const n = tokens[i++].n, skip = eat("offset") ? tokens[i++].n : 0; out = out.slice(skip, skip + n); }
  return out.map(({ values }) => values);
}`,

  exactDecimal: String.raw`
function exactDecimal(expression) {
  const text = expression.replace(/\s/g, "");
  const gcd = (a, b) => { while (b) [a, b] = [b, a % b]; return a < 0n ? -a : a; };
  const make = (n, d) => { if (!d) throw "zero"; const g = gcd(n, d) || 1n; return d < 0n ? [-n / g, -d / g] : [n / g, d / g]; };
  let i = 0;
  function atom() {
    if (text[i] === "(") { i++; const v = sum(); i++; return v; }
    const [all, whole, , finite = "", , repeat = ""] = /^(\d*)(\.(\d*)(\((\d+)\))?)?/.exec(text.slice(i));
    i += all.length;
    const a = BigInt(whole + finite || 0), p = 10n ** BigInt(finite.length);
    if (!repeat) return make(a, p);
    const nines = 10n ** BigInt(repeat.length) - 1n;
    return make(a * nines + BigInt(repeat), p * nines);
  }
  function power() {
    const a = atom();
    if (text[i] !== "^") return a;
    i++;
    const [e] = unary();
    return e < 0n ? make(a[1] ** -e, a[0] ** -e) : [a[0] ** e, a[1] ** e];
  }
  function unary() { if (text[i] !== "-") return power(); i++; const [n, d] = unary(); return [-n, d]; }
  function product() {
    let a = unary();
    while (text[i] === "*" || text[i] === "/") { const op = text[i++], b = unary(); a = op === "*" ? make(a[0] * b[0], a[1] * b[1]) : make(a[0] * b[1], a[1] * b[0]); }
    return a;
  }
  function sum() {
    let a = product();
    while (text[i] === "+" || text[i] === "-") { const s = text[i++] === "+" ? 1n : -1n, b = product(); a = make(a[0] * b[1] + s * b[0] * a[1], a[1] * b[1]); }
    return a;
  }
  let n, d;
  try { [n, d] = sum(); } catch (e) { if (e !== "zero") throw e; return "undefined"; }
  const sign = n < 0n ? "-" : "";
  if (n < 0n) n = -n;
  let rest = n % d, digits = "";
  const seen = new Map();
  while (rest && !seen.has(rest)) { seen.set(rest, digits.length); rest *= 10n; digits += rest / d; rest %= d; }
  if (rest) digits = digits.slice(0, seen.get(rest)) + "(" + digits.slice(seen.get(rest)) + ")";
  return sign + n / d + (digits && "." + digits);
}`,

  assign: String.raw`
function assign(cost) {
  const n = cost.length;
  if (!n) return [];
  const m = cost[0].length, u = Array(n + 1).fill(0), v = Array(m + 1).fill(0), p = Array(m + 1).fill(0), way = Array(m + 1).fill(0);
  for (let i = 1; i <= n; i++) {
    p[0] = i;
    let j0 = 0;
    const min = Array(m + 1).fill(Infinity), used = Array(m + 1).fill(false);
    do {
      used[j0] = true;
      const i0 = p[j0];
      let delta = Infinity, j1 = -1;
      for (let j = 1; j <= m; j++) if (!used[j]) {
        const c = cost[i0 - 1][j - 1], now = c === null ? Infinity : c - u[i0] - v[j];
        if (now < min[j]) { min[j] = now; way[j] = j0; }
        if (min[j] < delta) { delta = min[j]; j1 = j; }
      }
      if (j1 < 0) return null;
      for (let j = 0; j <= m; j++) if (used[j]) { u[p[j]] += delta; v[j] -= delta; } else min[j] -= delta;
      j0 = j1;
    } while (p[j0]);
    while (j0) { p[j0] = p[way[j0]]; j0 = way[j0]; }
  }
  const out = Array(n);
  for (let j = 1; j <= m; j++) if (p[j]) out[p[j] - 1] = j - 1;
  return out;
}`,

  runLisp: String.raw`
function runLisp(source) {
  const tokens = source.replace(/;.*/g, "").match(/[()']|[^\s()']+/g) ?? [], out = [];
  let i = 0;
  class Sym { constructor(name) { this.name = name; } }
  const symbols = new Map();
  const sym = (name) => symbols.get(name) ?? (symbols.set(name, new Sym(name)), symbols.get(name));
  function read() {
    const t = tokens[i++];
    if (t === "'") return [sym("quote"), read()];
    if (t === "(") { const list = []; while (tokens[i] !== ")") list.push(read()); i++; return list; }
    return t === "#t" ? true : t === "#f" ? false : /^-?\d+$/.test(t) ? Number(t) : sym(t);
  }
  const show = (v) => (Array.isArray(v) ? "(" + v.map(show).join(" ") + ")" : v === true ? "#t" : v === false ? "#f" : v instanceof Sym ? v.name : String(v));
  const undefinedName = (name) => { throw { undefinedName: name }; };
  const find = (env, name) => { for (; env; env = env.up) if (env.vars.has(name)) return env.vars; return undefinedName(name); };
  const whole = (n) => n + 0 || 0;
  const builtins = {
    "+": (...a) => a.reduce((x, y) => x + y, 0), "*": (...a) => a.reduce((x, y) => x * y, 1),
    "-": (a, ...b) => (b.length ? b.reduce((x, y) => x - y, a) : whole(-a)),
    quotient: (a, b) => whole(Math.trunc(a / b)), remainder: (a, b) => whole(a % b),
    "=": (a, b) => a === b, "<": (a, b) => a < b, ">": (a, b) => a > b, "<=": (a, b) => a <= b, ">=": (a, b) => a >= b,
    cons: (a, b) => [a, ...b], car: (a) => a[0], cdr: (a) => a.slice(1), list: (...a) => a,
    "null?": (a) => Array.isArray(a) && !a.length, "eq?": (a, b) => a === b || (Array.isArray(a) && Array.isArray(b) && !a.length && !b.length),
    not: (a) => a === false, print: (a) => (out.push(show(a)), a),
  };
  const child = (up, names = [], values = []) => ({ up, vars: new Map(names.map((n, k) => [n.name, values[k]])) });
  const global = child(null);
  for (const [name, f] of Object.entries(builtins)) global.vars.set(name, f);
  function run(x, env) {
    const body = (list) => { for (const e of list.slice(0, -1)) run(e, env); x = list.at(-1); };
    for (;;) {
      if (x instanceof Sym) return find(env, x.name).get(x.name);
      if (!Array.isArray(x)) return x;
      const [head, ...rest] = x;
      switch (head instanceof Sym ? head.name : "") {
        case "quote": return rest[0];
        case "if": x = run(rest[0], env) !== false ? rest[1] : rest[2]; continue;
        case "cond": { const hit = rest.find(([c]) => c === sym("else") || run(c, env) !== false); if (!hit) return false; body(hit.slice(1)); continue; }
        case "define": {
          const [target, ...more] = rest;
          if (Array.isArray(target)) env.vars.set(target[0].name, { names: target.slice(1), code: more, env });
          else env.vars.set(target.name, run(more[0], env));
          return false;
        }
        case "lambda": return { names: rest[0], code: rest.slice(1), env };
        case "let": env = child(env, rest[0].map(([n]) => n), rest[0].map(([, v]) => run(v, env))); body(rest.slice(1)); continue;
        case "begin": body(rest); continue;
        case "set!": { const value = run(rest[1], env); find(env, rest[0].name).set(rest[0].name, value); return value; }
        case "and": case "or": {
          if (!rest.length) return head.name === "and";
          let value, stop = false;
          for (const e of rest.slice(0, -1)) { value = run(e, env); if ((value === false) === (head.name === "and")) { stop = true; break; } }
          if (stop) return value;
          x = rest.at(-1);
          continue;
        }
      }
      const f = run(head, env), args = rest.map((e) => run(e, env));
      if (typeof f === "function") return f(...args);
      env = child(f.env, f.names, args);
      body(f.code);
    }
  }
  try { while (i < tokens.length) run(read(), global); }
  catch (e) { if (!e.undefinedName) throw e; out.push("error: undefined " + e.undefinedName); }
  return out;
}`,

  inflate: String.raw`
function inflate(bytes) {
  let at = 0;
  const out = [];
  const bit = () => { const b = (bytes[at >> 3] >> (at & 7)) & 1; at++; return b; };
  const bits = (n) => { let v = 0; for (let k = 0; k < n; k++) v |= bit() << k; return v; };
  function table(lengths) {
    const count = Array(16).fill(0), start = Array(16).fill(0), symbols = [];
    for (const l of lengths) if (l) count[l]++;
    for (let l = 1; l < 16; l++) start[l] = start[l - 1] + count[l - 1];
    const next = [...start];
    lengths.forEach((l, s) => { if (l) symbols[next[l]++] = s; });
    return () => {
      let code = 0, first = 0, index = 0;
      for (let l = 1; l < 16; l++) {
        code |= bit();
        if (code - first < count[l]) return symbols[index + code - first];
        index += count[l];
        first = (first + count[l]) << 1;
        code <<= 1;
      }
      throw new Error("bad code");
    };
  }
  const L = [3,4,5,6,7,8,9,10,11,13,15,17,19,23,27,31,35,43,51,59,67,83,99,115,131,163,195,227,258];
  const LX = [0,0,0,0,0,0,0,0,1,1,1,1,2,2,2,2,3,3,3,3,4,4,4,4,5,5,5,5,0];
  const D = [1,2,3,4,5,7,9,13,17,25,33,49,65,97,129,193,257,385,513,769,1025,1537,2049,3073,4097,6145,8193,12289,16385,24577];
  for (let last = 0; !last; ) {
    last = bit();
    const type = bits(2);
    if (type === 0) {
      at = Math.ceil(at / 8) * 8;
      const n = bits(16);
      bits(16);
      for (let k = 0; k < n; k++) out.push(bits(8));
      continue;
    }
    let literal, distance;
    if (type === 1) {
      literal = table(Array.from({ length: 288 }, (_, s) => (s < 144 ? 8 : s < 256 ? 9 : s < 280 ? 7 : 8)));
      distance = table(Array(30).fill(5));
    } else {
      const nl = bits(5) + 257, nd = bits(5) + 1, nc = bits(4) + 4, order = Array(19).fill(0);
      [16,17,18,0,8,7,9,6,10,5,11,4,12,3,13,2,14,1,15].slice(0, nc).forEach((s) => (order[s] = bits(3)));
      const code = table(order), lengths = [];
      while (lengths.length < nl + nd) {
        const s = code();
        if (s < 16) lengths.push(s);
        else { const v = s === 16 ? lengths.at(-1) : 0; for (let k = s === 16 ? 3 + bits(2) : s === 17 ? 3 + bits(3) : 11 + bits(7); k; k--) lengths.push(v); }
      }
      literal = table(lengths.slice(0, nl));
      distance = table(lengths.slice(nl));
    }
    for (let s; (s = literal()) !== 256; ) {
      if (s < 256) { out.push(s); continue; }
      const n = L[s - 257] + bits(LX[s - 257]), d = distance(), back = D[d] + bits(d < 4 ? 0 : (d >> 1) - 1);
      for (let k = 0; k < n; k++) out.push(out[out.length - back]);
    }
  }
  return out;
}`,

  outline: String.raw`
function outline(rects) {
  rects = rects.filter(([a, b, c, d]) => a < c && b < d);
  const xs = [...new Set(rects.flatMap(([a, , c]) => [a, c]))].sort((a, b) => a - b), ys = [...new Set(rects.flatMap(([, b, , d]) => [b, d]))].sort((a, b) => a - b);
  const xi = new Map(xs.map((x, i) => [x, i])), yi = new Map(ys.map((y, i) => [y, i])), w = xs.length + 1;
  const open = ys.map(() => []);
  for (const [a, b, c, d] of rects) { open[yi.get(b)].push([xi.get(a), xi.get(c), 1]); open[yi.get(d)].push([xi.get(a), xi.get(c), -1]); }
  const change = new Int32Array(w);
  let area = 0, perimeter = 0, before = new Uint8Array(w);
  ys.forEach((y, r) => {
    for (const [a, c, s] of open[r]) { change[a] += s; change[c] -= s; }
    const now = new Uint8Array(w), height = (ys[r + 1] ?? y) - y;
    let depth = 0, was = 0;
    for (let k = 0; k < xs.length; k++) {
      depth += change[k];
      now[k] = depth > 0 ? 1 : 0;
      const width = (xs[k + 1] ?? xs[k]) - xs[k];
      if (now[k]) area += width * height;
      if (now[k] !== was) perimeter += height;
      if (now[k] !== before[k]) perimeter += width;
      was = now[k];
    }
    before = now;
  });
  return { area, perimeter };
}`,

  countMoves: String.raw`
function countMoves(fen, depth) {
  const [placement, side, rights, target] = fen.split(" ");
  const board = Array(128).fill("");
  placement.split("/").forEach((row, r) => { let f = 0; for (const c of row) if (c > "0" && c < "9") f += +c; else board[r * 16 + f++] = c; });
  const square = (s) => (8 - +s[1]) * 16 + s.charCodeAt(0) - 97;
  const white = (p) => p < "a";
  const N = [-33, -31, -18, -14, 14, 18, 31, 33], B = [-17, -15, 15, 17], R = [-16, -1, 1, 16], K = [...B, ...R];
  function attacked(s, byWhite) {
    const mine = (c) => (byWhite ? c.toUpperCase() : c);
    for (const d of byWhite ? [15, 17] : [-15, -17]) if (!((s + d) & 0x88) && board[s + d] === mine("p")) return true;
    for (const d of N) if (!((s + d) & 0x88) && board[s + d] === mine("n")) return true;
    for (const d of K) {
      const slider = B.includes(d) ? "b" : "r";
      for (let t = s + d, n = 1; !(t & 0x88); t += d, n++) {
        const p = board[t];
        if (!p) continue;
        if (p === mine(slider) || p === mine("q") || (n === 1 && p === mine("k"))) return true;
        break;
      }
    }
    return false;
  }
  const corner = { 0: "q", 7: "k", 112: "Q", 119: "K" };
  function count(w, castle, ep, left) {
    if (!left) return 1;
    let total = 0;
    const king = w ? "K" : "k";
    const play = (from, to, piece = board[from], extra = null, nextEp = -1) => {
      const old = [[from, board[from]], [to, board[to]]];
      if (extra) old.push([extra[0], board[extra[0]]], [extra[1], board[extra[1]]]);
      board[from] = ""; board[to] = piece;
      if (extra) { const p = extra[2]; board[extra[0]] = ""; if (p) board[extra[1]] = p; }
      if (!attacked(board.indexOf(king), !w)) {
        let c = castle;
        if (piece === king) c = c.replace(w ? /[KQ]/g : /[kq]/g, "");
        for (const s of [from, to]) if (corner[s]) c = c.replace(corner[s], "");
        total += count(!w, c, nextEp, left - 1);
      }
      for (const [s, p] of old.reverse()) board[s] = p;
    };
    for (let s = 0; s < 120; s++) {
      if (s & 0x88) continue;
      const p = board[s];
      if (!p || white(p) !== w) continue;
      const kind = p.toLowerCase();
      if (kind === "p") {
        const d = w ? -16 : 16, rank = s >> 4;
        const go = (to, extra, next) => {
          if (to >> 4 === (w ? 0 : 7)) for (const q of "qrbn") play(s, to, w ? q.toUpperCase() : q);
          else play(s, to, p, extra, next);
        };
        if (!board[s + d]) { go(s + d); if (rank === (w ? 6 : 1) && !board[s + 2 * d]) go(s + 2 * d, null, s + d); }
        for (const t of [s + d - 1, s + d + 1]) {
          if (t & 0x88) continue;
          if (board[t] && white(board[t]) !== w) go(t);
          else if (t === ep) go(t, [t - d, t - d, ""]);
        }
        continue;
      }
      const slides = "bqr".includes(kind);
      for (const d of { n: N, b: B, r: R, q: K, k: K }[kind]) for (let t = s + d; !(t & 0x88); t += d) {
        if (!board[t] || white(board[t]) !== w) play(s, t);
        if (board[t] || !slides) break;
      }
      if (kind === "k" && !attacked(s, !w)) {
        const rook = w ? "R" : "r";
        if (castle.includes(w ? "K" : "k") && !board[s + 1] && !board[s + 2] && !attacked(s + 1, !w)) play(s, s + 2, p, [s + 3, s + 1, rook]);
        if (castle.includes(w ? "Q" : "q") && !board[s - 1] && !board[s - 2] && !board[s - 3] && !attacked(s - 1, !w)) play(s, s - 2, p, [s - 4, s - 1, rook]);
      }
    }
    return total;
  }
  return count(side === "w", rights, target === "-" ? -1 : square(target), depth);
}`,
};
