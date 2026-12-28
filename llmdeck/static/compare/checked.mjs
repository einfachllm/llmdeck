// Hard tasks whose answers are checked: [name, prompt, function, tests].
// Tests are [title, calls], and a call is [arguments, expected]. `expected` is the
// result, or a function that returns what is wrong with a result.
export const CODE =
  " Return the complete solution as one JavaScript code block without imports, examples or tests. It is run against hidden tests, so follow every rule exactly.";

/** Repeatable random whole numbers from 0 to below `n`. */
function randomizer(seed) {
  return (n) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 2 ** 32) * n);
  };
}
const range = (n, make = (i) => i) => Array.from({ length: n }, (_, i) => make(i));
/** One test per line: title, argument, expected. */
const single = (rows) => rows.map(([title, input, expected]) => [title, [[[input], expected]]]);

// ---- Spreadsheet
const sheet = (title, cells, expected) => [title, [[[cells], (got) => {
  const wrong = Object.keys(expected).find((key) => typeof expected[key] === "number" ? !(Math.abs(got[key] - expected[key]) < 1e-9) : got[key] !== expected[key]);
  if (wrong) return `gave ${JSON.stringify(got[wrong])} for ${wrong} instead of ${JSON.stringify(expected[wrong])}`;
  return Object.keys(got).length === Object.keys(cells).length ? null : "did not return exactly the given cells";
}]]];
const sheetTests = () => [
  sheet("Plain values", { A1: "5", A2: "-2.5", A3: "hello", A4: "12 apples" }, { A1: 5, A2: -2.5, A3: "hello", A4: "12 apples" }),
  sheet("Precedence", { A1: "=2+3*4", A2: "=(2+3)*4", A3: "=10-4-3", A4: "=100/10/5", A5: "= 1 + 2 = 3" }, { A1: 14, A2: 20, A3: 3, A4: 2, A5: 1 }),
  sheet("Powers and signs", { A1: "=2^3^2", A2: "=-2^2", A3: "=2^-1", A4: "=(-2)^2", A5: "=--3", A6: "=4*-2" }, { A1: 512, A2: -4, A3: 0.5, A4: 4, A5: 3, A6: -8 }),
  sheet("Comparisons", { A1: "=1+1>=2", A2: "=3<>3", A3: "=2<1", A4: "=(1<2)+(2<=2)", A5: "=5>4" }, { A1: 1, A2: 0, A3: 0, A4: 2, A5: 1 }),
  sheet("References in any order", { C1: "=B1*2", B1: "=A1+1", A1: "4", AA10: "=C1+B1" }, { C1: 10, B1: 5, A1: 4, AA10: 15 }),
  sheet("Ranges skip text and gaps", { A1: "1", B1: "x", A2: "7", B3: "4", C1: "=SUM(A1:B3)", C2: "=COUNT(A1:B3)", C3: "=MIN(A1:B3)", C4: "=MAX(A1:B3, 9, A2*2)" }, { C1: 12, C2: 3, C3: 1, C4: 14 }),
  sheet("Ranges over nothing", { A1: "=SUM(X1:Z9)", A2: "=COUNT(X1:Z9)", A3: "=MIN(X1:Z9)", A4: "=X1+3" }, { A1: 0, A2: 0, A3: 0, A4: 3 }),
  sheet("Range across column Z", { Y1: "1", Z1: "2", AA1: "3", AB1: "4", AC1: "5", A1: "=SUM(Y1:AB1)" }, { A1: 10 }),
  sheet("Text in a calculation", { A1: "abc", B1: "=A1+1", B2: "=-A1", B3: "=B1*2" }, { B1: "#VALUE!", B2: "#VALUE!", B3: "#VALUE!" }),
  sheet("Division by zero spreads", { A1: "=1/0", A2: "=A1+1", A3: "=SUM(A1:A2)", A4: "=1/X9", A5: "=0/5" }, { A1: "#DIV/0!", A2: "#DIV/0!", A3: "#DIV/0!", A4: "#DIV/0!", A5: 0 }),
  sheet("Broken formulas", { A1: "=2+", A2: "=(1", A3: "=FOO(1)", A4: "=1 2", A5: "=", A6: "=A1+1" }, { A1: "#ERROR!", A2: "#ERROR!", A3: "#ERROR!", A4: "#ERROR!", A5: "#ERROR!", A6: "#ERROR!" }),
  sheet("Cycles", { A1: "=B1", B1: "=C1+1", C1: "=A1", D1: "=A1*2", E1: "=E1", F1: "=SUM(F1:F3)", G1: "7" }, { A1: "#CYCLE!", B1: "#CYCLE!", C1: "#CYCLE!", D1: "#CYCLE!", E1: "#CYCLE!", F1: "#CYCLE!", G1: 7 }),
  sheet("IF looks only at the chosen branch", { A1: "=IF(1, 2, A1)", A2: "=IF(0, 1/0, 5)", A3: "=IF(A2>4, IF(A2=5, 10, 20), 30)", A4: "=IF(1/0, 1, 2)", A5: "=IF(0, 1, A5)" }, { A1: 2, A2: 5, A3: 10, A4: "#DIV/0!", A5: "#CYCLE!" }),
  sheet("A chain where every cell is used twice", { A1: "1", ...Object.fromEntries(range(45, (i) => [`A${i + 2}`, `=A${i + 1}+A${i + 1}`])) }, { A46: 2 ** 45 }),
];

// ---- Regular expressions. The browser's own engine knows the right answers.
const patterns = (title, ...groups) => [title, groups.flatMap(([pattern, ...texts]) =>
  texts.map((text) => [[pattern, text], new RegExp(`^(?:${pattern})$`, "s").test(text)]))];
function randomPattern(random, depth) {
  const pick = random(depth ? 9 : 4);
  const inner = () => randomPattern(random, depth - 1);
  if (pick < 3) return "abc"[pick];
  if (pick === 3) return [".", "[ab]", "[^a]", "[a-b]"][random(4)];
  if (pick < 6) return inner() + inner();
  if (pick === 6) return `(${inner()}|${inner()})`;
  return `(${inner()})${["*", "+", "?", "{2}", "{1,2}", "{1,}"][random(6)]}`;
}
const regexTests = () => {
  const random = randomizer(7);
  const word = () => range(random(7), () => "abc"[random(3)]).join("");
  return [
    patterns("Whole text", ["abc", "abc", "abcd", "xabc", ""], ["", "", "a"], ["a.c", "abc", "a\nc", "ac"]),
    patterns("Repeats", ["ab*c", "ac", "abbbc", "abb"], ["ab+c", "ac", "abc"], ["ab?c", "ac", "abc", "abbc"]),
    patterns("Counted repeats", ["a{3}", "aa", "aaa", "aaaa"], ["a{2,}", "a", "aa", "aaaaa"], ["(ab){1,2}", "", "ab", "abab", "ababab"], ["a{0}b", "b", "ab"], ["a{0,2}", "", "aa", "aaa"]),
    patterns("Choices", ["cat|dog", "cat", "dog", "catdog", "cado"], ["a(b|cd)e", "abe", "acde", "abcde"], ["a(|b)c", "ac", "abc"], ["ab|", "", "ab", "a"]),
    patterns("Character classes", ["[a-cx]+", "abcx", "d", ""], ["[^a-c]", "d", "a", "", "\n"], ["[a-]+", "a-a", "b"], ["[.*]+", ".*", "a"], ["[\\]x]+", "]x", "\\"]),
    patterns("Escapes", ["\\d+\\.\\d{2}", "3.14", "3x14", "3.1"], ["\\w+", "a_9", "a-9"], ["a\\*", "a*", "aa"], ["\\(\\\\\\)", "(\\)", "()"], ["\\s\\s", " \t", " a"], ["[\\d_]+", "1_2", "a"]),
    patterns("Nested groups", ["((a|b)*c)+", "abcbac", "c", "ab"], ["(a(b(c)?)?)*", "abcaba", "abcb"], ["((ab)*)*", "abab", "", "aba"]),
    ["400 random patterns", range(400, () => {
      const pattern = randomPattern(random, 4);
      const text = word();
      return [[pattern, text], new RegExp(`^(?:${pattern})$`, "s").test(text)];
    })],
    ["No exponential time", [
      [["(a*)*b", "a".repeat(2000)], false],
      [["(a|a)*b", "a".repeat(2000)], false],
      [["(a|aa)+", "a".repeat(2000)], true],
      [["(a?){40}a{40}", "a".repeat(40)], true],
      [["(.*a){12}", "a".repeat(11) + "b".repeat(500)], false],
    ]],
  ];
};

// ---- Shortest diff
const editsNeeded = (a, b) => {
  let row = new Array(b.length + 1).fill(0);
  for (const line of a) {
    const next = [0];
    for (let j = 1; j <= b.length; j++) next[j] = line === b[j - 1] ? row[j - 1] + 1 : Math.max(row[j], next[j - 1]);
    row = next;
  }
  return a.length + b.length - 2 * row[b.length];
};
const diffCall = (a, b, needed = editsNeeded(a, b)) => [[a, b], (got) => {
  const side = (skip) => got.filter(([op]) => op !== skip).map(([, line]) => line);
  const equal = (x, y) => x.length === y.length && x.every((line, i) => line === y[i]);
  if (!got.every(([op]) => op === " " || op === "-" || op === "+")) return "uses an unknown mark";
  if (!equal(side("+"), a)) return "does not contain the old lines in order";
  if (!equal(side("-"), b)) return "does not contain the new lines in order";
  const edits = got.filter(([op]) => op !== " ").length;
  if (edits !== needed) return `needs ${edits} changes instead of ${needed}`;
  return got.some(([op], i) => op === "-" && got[i - 1]?.[0] === "+") ? "puts an added line directly before a removed one" : null;
}];
const diffTests = () => {
  const random = randomizer(11);
  const lines = (n, kinds) => range(n, () => "abcdefghij"[random(kinds)]);
  // Every line is unique, so exactly the lines taken out and put in are needed.
  const old = range(50_000, (i) => `line ${i}`);
  const edited = old.flatMap((line, i) => (i % 2500 === 7 ? [] : i % 2500 === 1200 ? [line, `new ${i}`] : [line]));
  return [
    ["Nothing to do", [diffCall([], []), diffCall(["a", "b"], ["a", "b"])]],
    ["One side is empty", [diffCall([], ["a", "b"]), diffCall(["a", "b"], [])]],
    ["Simple changes", [diffCall(["a", "b", "c"], ["a", "x", "c"]), diffCall(["a", "b"], ["b"]), diffCall(["b"], ["a", "b", "c"])]],
    ["Myers' example", [diffCall([..."abcabba"], [..."cbabac"], 5)]],
    ["Empty and repeated lines", [diffCall(["", "", "a", ""], ["", "a", "", ""]), diffCall(["a", "a", "a"], ["a", "a"])]],
    ["Removed before added", [diffCall(["a", "b", "c", "d"], ["w", "x", "y", "z"]), diffCall(["k", "a", "b", "k"], ["k", "x", "y", "k"])]],
    ["300 random texts", range(300, () => diffCall(lines(random(14), 2 + random(4)), lines(random(14), 2 + random(4))))],
    ["400 lines rewritten", [diffCall(lines(400, 10), lines(400, 10))]],
    ["50,000 lines, 40 changes", [diffCall(old, edited, 40)]],
  ];
};

// ---- Sudoku
const solved = (got, grid) => {
  if (typeof got !== "string" || !/^[1-9]{81}$/.test(got)) return `gave ${JSON.stringify(got)} instead of a solution`;
  if ([...grid].some((digit, i) => digit !== "." && digit !== got[i])) return "changed a given digit";
  for (let unit = 0; unit < 9; unit++) {
    const cells = [
      range(9, (i) => got[unit * 9 + i]),
      range(9, (i) => got[i * 9 + unit]),
      range(9, (i) => got[Math.floor(unit / 3) * 27 + (unit % 3) * 3 + Math.floor(i / 3) * 9 + (i % 3)]),
    ];
    if (cells.some((digits) => new Set(digits).size < 9)) return "repeats a digit";
  }
  return null;
};
const EASY = "53..7....6..195....98....6.8...6...34..8.3..17...2...6.6....28....419..5....8..79";
const FULL = "534678912672195348198342567859761423426853791713924856961537284287419635345286179";
const sudokuTests = () =>
  single([
    ["Easy puzzle", EASY, solved],
    ["Already solved", FULL, FULL],
    ["One empty cell", FULL.replace("5", "."), FULL],
    ["Hard puzzle", "8..........36......7..9.2...5...7.......457.....1...3...1....68..85...1..9....4..", solved],
    ["17 givens", "000000010400000000020000000000050407008000300001090000300400200050100000000806000".replaceAll("0", "."), solved],
    ["Made to defeat trial and error", "..............3.85..1.2.......5.7.....4...1...9.......5......73..2.1........4...9", solved],
    ["Two equal digits in a row", `55${EASY.slice(2)}`, "none"],
    ["Full, but wrong", `${FULL.slice(0, 80)}8`, "none"],
    ["A cell without a candidate", `12345678.........9${".".repeat(63)}`, "none"],
    ["Two solutions", [...FULL].map((digit, i) => ([3, 4, 30, 31].includes(i) ? "." : digit)).join(""), "multiple"],
    ["Empty grid", ".".repeat(81), "multiple"],
    ["16 givens are never enough", "000000010400000000020000000000050407008000300001090000300400200050100000000800000".replaceAll("0", "."), "multiple"],
  ]);

// ---- Cron
const cron = (title, expression, from, ...expected) => [title, [[[expression, from, Math.max(expected.length, 1)], expected]]];
const cronTests = () => [
  cron("Every minute, strictly later", "* * * * *", "2026-01-01T00:00:00Z", "2026-01-01T00:01:00Z", "2026-01-01T00:02:00Z"),
  cron("Seconds are cut off", "* * * * *", "2026-12-31T23:59:30Z", "2027-01-01T00:00:00Z"),
  cron("Steps and lists", "*/20,5 9 * * *", "2026-03-01T09:00:00Z", "2026-03-01T09:05:00Z", "2026-03-01T09:20:00Z", "2026-03-01T09:40:00Z", "2026-03-02T09:00:00Z"),
  cron("Step in a range", "0 8-18/4 * * *", "2026-03-01T12:00:00Z", "2026-03-01T16:00:00Z", "2026-03-02T08:00:00Z"),
  cron("Step from one value", "50/4 0 * * *", "2026-03-01T00:00:00Z", "2026-03-01T00:50:00Z", "2026-03-01T00:54:00Z", "2026-03-01T00:58:00Z", "2026-03-02T00:50:00Z"),
  cron("Weekday names", "30 6 * * mon-Wed", "2026-12-25T00:00:00Z", "2026-12-28T06:30:00Z", "2026-12-29T06:30:00Z", "2026-12-30T06:30:00Z", "2027-01-04T06:30:00Z"),
  cron("Sunday is 0 and 7", "0 0 * * 5-7", "2026-12-24T12:00:00Z", "2026-12-25T00:00:00Z", "2026-12-26T00:00:00Z", "2026-12-27T00:00:00Z", "2027-01-01T00:00:00Z"),
  cron("Month names", "0 0 1 FEB,nov *", "2026-02-01T00:00:00Z", "2026-11-01T00:00:00Z", "2027-02-01T00:00:00Z"),
  cron("Day of month or weekday", "0 0 13 * FRI", "2026-02-07T00:00:00Z", "2026-02-13T00:00:00Z", "2026-02-20T00:00:00Z", "2026-02-27T00:00:00Z", "2026-03-06T00:00:00Z", "2026-03-13T00:00:00Z"),
  cron("Day of month and weekday after a star", "0 0 */10 * MON", "2026-01-01T00:00:00Z", "2026-05-11T00:00:00Z", "2026-06-01T00:00:00Z", "2026-08-31T00:00:00Z", "2026-09-21T00:00:00Z"),
  cron("Months without a 31st", "0 12 31 * *", "2026-01-31T12:00:00Z", "2026-03-31T12:00:00Z", "2026-05-31T12:00:00Z", "2026-07-31T12:00:00Z", "2026-08-31T12:00:00Z"),
  cron("Last day of the month", "59 23 L * *", "2027-12-31T23:59:00Z", "2028-01-31T23:59:00Z", "2028-02-29T23:59:00Z", "2028-03-31T23:59:00Z", "2028-04-30T23:59:00Z"),
  cron("Leap days around 2100", "0 0 29 2 *", "2092-03-01T00:00:00Z", "2096-02-29T00:00:00Z", "2104-02-29T00:00:00Z", "2108-02-29T00:00:00Z"),
  cron("Never", "0 0 30 2 *", "2026-01-01T00:00:00Z"),
];

// ---- SQL
const tables = {
  staff: [
    { id: 1, name: "Ada", dept: 1, pay: 100, boss: null },
    { id: 2, name: "Bob", dept: 1, pay: 80, boss: 1 },
    { id: 3, name: "Cleo", dept: 2, pay: 80, boss: 1 },
    { id: 4, name: "Dan", dept: 2, pay: null, boss: 3 },
    { id: 5, name: "Eve", dept: null, pay: 60, boss: 3 },
    { id: 6, name: "O'Neil", dept: 3, pay: 120, boss: 1 },
  ],
  dept: [
    { id: 1, title: "Lab" },
    { id: 2, title: "Shop" },
    { id: 3, title: "Office" },
    { id: 4, title: "Roof" },
  ],
  nothing: [],
};
const sql = (title, ...pairs) => [title, pairs.map(([text, expected]) => [[text, tables], expected])];
const sqlTests = () => [
  sql("Columns and arithmetic", ["SELECT name, pay * 2 + 1 FROM staff WHERE id <= 2", [["Ada", 201], ["Bob", 161]]], ["select ID from STAFF where 10 - 2 - 3 = 5 and id = 4", [[4]]]),
  sql("AND before OR, NOT before AND", ["SELECT id FROM staff WHERE id = 1 OR id = 2 AND pay = 0", [[1]]], ["SELECT id FROM staff WHERE NOT id = 1 AND id < 4", [[2], [3]]]),
  sql("NULL in comparisons", ["SELECT id FROM staff WHERE pay <> 80", [[1], [5], [6]]], ["SELECT id FROM staff WHERE NOT (pay > 70)", [[5]]], ["SELECT id FROM staff WHERE pay = NULL", []], ["SELECT id FROM staff WHERE pay IS NULL OR dept IS NULL", [[4], [5]]]),
  sql("NULL in calculations and lists", ["SELECT pay + 1 FROM staff WHERE id = 4", [[null]]], ["SELECT id FROM staff WHERE id NOT IN (1, NULL)", []], ["SELECT id FROM staff WHERE id IN (6, NULL, 2)", [[2], [6]]]),
  sql("BETWEEN, LIKE and quotes", ["SELECT id FROM staff WHERE pay BETWEEN 60 AND 80 AND id > 2", [[3], [5]]], ["SELECT id FROM staff WHERE name LIKE '%e%'", [[3], [5], [6]]], ["SELECT id FROM staff WHERE name LIKE '_o_'", [[2]]], ["SELECT id FROM staff WHERE name = 'O''Neil'", [[6]]], ["SELECT id FROM staff WHERE name NOT LIKE '%a%' AND id NOT BETWEEN 3 AND 9", [[2]]]),
  sql("JOIN", ["SELECT s.name, d.title FROM staff s JOIN dept d ON s.dept = d.id WHERE d.title <> 'Lab'", [["Cleo", "Shop"], ["Dan", "Shop"], ["O'Neil", "Office"]]]),
  sql("LEFT JOIN", ["SELECT d.title, s.name FROM dept d LEFT JOIN staff AS s ON s.dept = d.id AND s.pay > 90", [["Lab", "Ada"], ["Shop", null], ["Office", "O'Neil"], ["Roof", null]]], ["SELECT d.title FROM dept d LEFT JOIN staff s ON s.dept = d.id WHERE s.id IS NULL", [["Roof"]]]),
  sql("A table joined with itself twice", ["SELECT a.name, b.name, c.name FROM staff a JOIN staff b ON a.boss = b.id LEFT JOIN staff c ON b.boss = c.id WHERE a.id > 3", [["Dan", "Cleo", "Ada"], ["Eve", "Cleo", "Ada"], ["O'Neil", "Ada", null]]]),
  sql("Totals", ["SELECT COUNT(*), COUNT(pay), COUNT(DISTINCT pay), SUM(pay), AVG(pay), MIN(name), MAX(pay) FROM staff", [[6, 5, 4, 440, 88, "Ada", 120]]], ["SELECT COUNT(*) FROM nothing", [[0]]], ["SELECT COUNT(id), SUM(id), MAX(id) FROM staff WHERE id > 9", [[0, null, null]]], ["SELECT id, COUNT(*) FROM staff WHERE id > 9 GROUP BY id", []]),
  sql("GROUP BY and HAVING", ["SELECT dept, COUNT(*) AS n, SUM(pay) FROM staff GROUP BY dept ORDER BY dept", [[null, 1, 60], [1, 2, 180], [2, 2, 80], [3, 1, 120]]], ["SELECT d.title, AVG(s.pay) / 2 FROM staff s JOIN dept d ON d.id = s.dept GROUP BY d.title HAVING COUNT(*) > 1 AND MAX(s.pay) >= 80 ORDER BY d.title DESC", [["Shop", 40], ["Lab", 45]]]),
  sql("ORDER BY", ["SELECT name FROM staff ORDER BY pay DESC, name DESC", [["O'Neil"], ["Ada"], ["Cleo"], ["Bob"], ["Eve"], ["Dan"]]], ["SELECT id, 0 - id AS turned FROM staff ORDER BY turned LIMIT 2", [[6, -6], [5, -5]]], ["SELECT id FROM staff ORDER BY pay", [[4], [5], [2], [3], [1], [6]]]),
  sql("LIMIT and OFFSET", ["SELECT id FROM staff ORDER BY id LIMIT 2 OFFSET 3", [[4], [5]]], ["SELECT id FROM staff LIMIT 0", []], ["SELECT id FROM staff ORDER BY id DESC LIMIT 9 OFFSET 5", [[1]]]),
  sql("Order by a total", ["SELECT dept FROM staff WHERE dept IS NOT NULL GROUP BY dept ORDER BY SUM(pay) DESC, dept LIMIT 2", [[1], [3]]]),
];

// ---- Exact decimals. 1/p has a period as long as the order of 10 modulo p.
function oneOver(prime) {
  let length = 1;
  for (let rest = 10 % prime; rest !== 1; rest = (rest * 10) % prime) length++;
  return `0.(${((10n ** BigInt(length) - 1n) / BigInt(prime)).toString().padStart(length, "0")})`;
}
const decimalTests = () => {
  const list = (title, ...pairs) => [title, pairs.map(([text, expected]) => [[text], expected])];
  return [
    list("Whole numbers", ["2+3*4", "14"], ["(2+3)*4", "20"], ["7-10", "-3"], ["10-4-3", "3"], [" 0 * -5 ", "0"]),
    list("Finite decimals", ["0.1+0.2", "0.3"], ["1/8", "0.125"], ["1.50*2", "3"], ["-1/40", "-0.025"], ["100/10/4", "2.5"]),
    list("Repeating decimals", ["1/3", "0.(3)"], ["1/7", "0.(142857)"], ["1/6", "0.1(6)"], ["-22/7", "-3.(142857)"], ["1/12", "0.08(3)"], ["1/700", "0.00(142857)"]),
    list("Repeating input", ["0.(3)*3", "1"], ["0.(9)", "1"], ["0.1(6)+1/3", "0.5"], ["1.(27)", "1.(27)"], ["0.(142857)*7", "1"], ["12.3(45)-12", "0.3(45)"], ["0.(33)", "0.(3)"]),
    list("Powers", ["2^10", "1024"], ["2^3^2", "512"], ["-2^2", "-4"], ["(-2)^3", "-8"], ["2^-2", "0.25"], ["(1/3+1/6)^-2", "4"], ["(2/3)^2", "0.(4)"], ["0^0", "1"]),
    list("Signs", ["--5", "5"], ["3--2", "5"], ["3*-2", "-6"], ["-(1/3)", "-0.(3)"], ["6/-4", "-1.5"]),
    list("Division by zero", ["1/0", "undefined"], ["1/(0.5-1/2)", "undefined"], ["0^-1", "undefined"], ["0*(1/0)", "undefined"]),
    list("Large numbers", ["2^200", (2n ** 200n).toString()], ["99999999999999999999*99999999999999999999", "9999999999999999999800000000000000000001"], ["10^30/10^29", "10"], ["1/2^40", `0.${(5n ** 40n).toString().padStart(40, "0")}`]),
    list("Long periods", ["1/97", oneOver(97)], ["1/1019", oneOver(1019)], ["1/9967", oneOver(9967)]),
  ];
};

// ---- Assignment
const costOf = (cost, picks) => picks.reduce((sum, column, row) => sum + cost[row][column], 0);
function cheapest(cost, row = 0, used = 0) {
  if (row === cost.length) return 0;
  let best = Infinity;
  cost[row].forEach((price, column) => {
    if (price !== null && !(used & (1 << column))) best = Math.min(best, price + cheapest(cost, row + 1, used | (1 << column)));
  });
  return best;
}
const assignCall = (cost, least = cheapest(cost)) => [[cost], (got) => {
  if (least === Infinity) return got === null ? null : `gave ${JSON.stringify(got)} instead of null`;
  if (got === null) return "gave null although there is an assignment";
  if (got.length !== cost.length || new Set(got).size !== got.length) return "does not give each row its own column";
  if (got.some((column, row) => typeof cost[row][column] !== "number")) return "uses a cell that is not allowed";
  return costOf(cost, got) === least ? null : `costs ${costOf(cost, got)} instead of ${least}`;
}];
const assignTests = () => {
  const random = randomizer(23);
  const small = (rows, columns, gaps) => range(rows, () => range(columns, () => (random(100) < gaps ? null : random(41) - 20)));
  // Prices from row and column values plus an extra that is 0 on a hidden
  // assignment: nothing can be cheaper than that one.
  const planted = (rows, columns, gaps) => {
    const order = range(columns);
    for (let i = columns - 1; i > 0; i--) {
      const j = random(i + 1);
      [order[i], order[j]] = [order[j], order[i]];
    }
    const byRow = range(rows, () => random(2000) - 500);
    const byColumn = new Array(columns).fill(0);
    for (const column of order.slice(0, rows)) byColumn[column] = -random(1000);
    const cost = byRow.map((value, row) =>
      byColumn.map((less, column) => (column === order[row] ? value + less : random(100) < gaps ? null : value + less + random(60))));
    return [cost, costOf(cost, order.slice(0, rows))];
  };
  return [
    ["Small tables", [assignCall([[5]]), assignCall([[4, 1, 3], [2, 0, 5], [3, 2, 2]]), assignCall([])]],
    ["Taking the cheapest first is wrong", [assignCall([[1, 2], [1, 100]]), assignCall([[1, 2, 3], [2, 4, 6], [3, 6, 9]])]],
    ["Negative prices", [assignCall([[-5, -9], [-9, -20]])]],
    ["More columns than rows", [assignCall([[9, 9, 1, 9], [9, 9, 0, 5]]), assignCall([[3, 1, 2]])]],
    ["Cells that are not allowed", [assignCall([[null, 1], [1, 100]]), assignCall([[1, null, null], [1, 2, null], [1, 2, 3]])]],
    ["No assignment", [assignCall([[2, 1], [1, 3]]), assignCall([[null]]), assignCall([[1, null, null], [2, null, null], [1, 1, 1]]), assignCall([[1, 2, null], [3, 4, null], [5, 6, null]])]],
    ["200 random tables", range(200, () => {
      const rows = 1 + random(6);
      return assignCall(small(rows, rows + random(2), random(60)));
    })],
    ["300 × 300", [assignCall(...planted(300, 300, 0))]],
    ["200 × 300 with gaps", [assignCall(...planted(200, 300, 60))]],
  ];
};

// ---- Lisp
const lispTests = () =>
  single([
    ["Arithmetic", "(print (+ 1 2 3)) (print (- 10 3 2)) (print (- 5)) (print (* 2 (+ 3 4))) (print (quotient -7 2)) (print (remainder -7 2)) (print (+))", ["6", "5", "-5", "14", "-3", "-1", "0"]],
    ["Lists", "(print '(1 (2 3) x)) (print (list)) (print (cons 1 '(2))) (print (car (cdr '(1 2 3)))) (print (list 1 #t #f 'a)) (print (null? '()))", ["(1 (2 3) x)", "()", "(1 2)", "2", "(1 #t #f a)", "#t"]],
    ["Only #f is false", "(print (if 0 'yes 'no)) (print (if '() 'yes 'no)) (print (if #f 'yes 'no)) (print (not 0)) (print (and 1 2)) (print (or #f 3)) (print (and)) (print (or))", ["yes", "yes", "no", "#f", "2", "3", "#t", "#f"]],
    ["Untaken branches do not run", "(if #t (print 1) (print 2)) (and #f (print 3)) (or 1 (print 4)) (cond (#f (print 5)) ((= 1 1) (print 6)) (else (print 7)))", ["1", "6"]],
    ["Recursion", "(define (fact n) (if (= n 0) 1 (* n (fact (- n 1))))) (print (fact 10)) (define (fib n) (cond ((< n 2) n) (else (+ (fib (- n 1)) (fib (- n 2)))))) (print (fib 20))", ["3628800", "6765"]],
    ["Closures keep their own state", "(define (counter) (let ((n 0)) (lambda () (set! n (+ n 1)) n))) (define a (counter)) (define b (counter)) (a) (a) (print (a)) (print (b))", ["3", "1"]],
    ["Names belong to where they are written", "(define x 1) (define (get) x) (define (test x) (get)) (print (test 5)) (let ((x 2) (y x)) (print (list x y))) (print x)", ["1", "(2 1)", "1"]],
    ["Definitions inside a function", "(define (f a) (define b (* a 2)) (define (g c) (+ b c)) (g 1)) (define b 100) (print (f 5)) (print b)", ["11", "100"]],
    ["Functions as values", "(define (map f l) (if (null? l) '() (cons (f (car l)) (map f (cdr l))))) (print (map (lambda (x) (* x x)) '(1 2 3))) (print ((if #t + *) 3 4)) (define (compose f g) (lambda (x) (f (g x)))) (print ((compose car cdr) '(7 8 9)))", ["(1 4 9)", "7", "8"]],
    ["Built-in names can be redefined", "(define (list x) (* x 2)) (print (list 4)) (define (use car) (car 1)) (print (use (lambda (x) (+ x 1))))", ["8", "2"]],
    ["Comments, layout and quotes", "; start\n(define\n  long-name! 3) ; (print 0)\n(print long-name!)(print(quote(a b)))\n(print (car '('a)))", ["3", "(a b)", "(quote a)"]],
    ["Undefined names stop the program", "(print 1) (print (+ 1 nope)) (print 2)", ["1", "error: undefined nope"]],
    ["set! needs a defined name", "(define a 1) (set! a 2) (print a) (set! zz 3) (print a)", ["2", "error: undefined zz"]],
    ["A million tail calls", "(define (loop n sum) (if (= n 0) sum (loop (- n 1) (+ sum n)))) (print (loop 1000000 0))", ["500000500000"]],
    ["Tail calls through cond, let, begin, and, or", "(define (even n) (cond ((= n 0) #t) (else (let ((m (- n 1))) (begin 1 (odd m)))))) (define (odd n) (and (> n 0) (or #f (even (- n 1))))) (print (even 200000)) (print (even 200001))", ["#t", "#f"]],
  ]);

// ---- Inflate
const WORDS = "the river runs under a quiet bridge while seven grey herons wait for morning light and nobody counts them".split(" ");
/** The texts behind the compressed data in `packed`. */
export const inflateTexts = {
  empty: () => "",
  stored: () => "Stored as it is.",
  fixed: () => "hello hello hello, fixed codes",
  overlap: () => "a".repeat(1000),
  dynamic: () => {
    const random = randomizer(5);
    return range(420, () => WORDS[random(WORDS.length)]).join(" ");
  },
  mixed: () => `${inflateTexts.stored()}${inflateTexts.dynamic().slice(0, 700)}${inflateTexts.fixed()}`,
  bytes: () => String.fromCharCode(...range(256), ...range(256, (i) => 255 - i)),
  far: () => {
    const random = randomizer(9);
    const start = range(200, () => String.fromCharCode(random(256))).join("");
    return start + "-".repeat(32_300) + start;
  },
  large: () => "0123456789abcdef".repeat(65_536),
};
const packed = {
  empty: "AwA=",
  stored: "ARAA7/9TdG9yZWQgYXMgaXQgaXMu",
  fixed: "y0jNyclXyECQOgppmRWpKQrJ+SmpxQA=",
  overlap: "S0wcBaNgFAx3AAA=",
  dynamic: "dVZbjsMwCLyKr+ZuvEmkxtG6SavefmVmMJCqH+v6wWOAgey2t7rWOd3XeTlSTq+8Hqmtz9Kw3fj+KM9S089+1uORMsWx/u4tHUuhyN+5lkMFcYCYWsoinOuUzjqVRpl21gctHEvZUiaIut/26Z1ubZ3mkl7Lei8QgBousoqpDx7nVt7iqUMUD32zlLbXiE1C7bCIm+74Q2uZgLtBKAuQrkZBGMObuJQQsCo0YFJHXVlfXFiESMf84aWIqQ7vJLagKjdaJzkABpFqUpA/PLmYKLUFckAKe8IHW7r1a4EiYXyutfowN0qE3Dr60WJHmblmoOsHmDeLoqhM9IicGVEWQWbU1wtOgUIgqtAgpecKdIIZse4pbTy5hv/BQgZYJ70e4cA7b2FdokOiJXuuWyGN1Ulo0fkid934uLd6XCoP5pxKO1czMuccsJDdUf8wPRA6qQ9x5k60EIb2p5zcVJCzybEJfb7jgBnNHChoBRQrzChEHEcIC+5531WtpKL+gd61+8DsHVmzdWu+lS3FcdwQ9xcWRtlRLqOCRwjlOIcI4dJ6gChbZaLVmY+yQid0PYDBV+9V9WSpI45TCU6McnHBFcYl7Puhzk6QiGJ54EMngRB7+AshZSoN2ljocXTk6N+H6aNQMaut3/a/WFjXn8NC9tNFgRHGCBYD0H+BjW0ReZjVH/3i6NrTNCybtWtAm9fxscOs6x/NPf+tGHW5tjXOsoWofWLDmDAL2c/oOml0ABY/34DPgx+KWpBjKf8=",
  mixed: "ABAA7/9TdG9yZWQgYXMgaXQgaXMuAAAA//9cUlGuwzAIuwpXY6+sibQmWppu2u0nsJna95MEMMZAtj5abas86lqmqLy1Thn1ZQPPjfHdXtbkrx9t7qKE47z3IbMYIc+j2kwgDMCSSQOsbZGjLTaIGUfbyTCLbaIU0fqtLx+5jbqsJu9SHwYA0uDQhGUNmuuwT1RyiVHBH8VGb1dt0arLom6W40U2pWAnRHII8TQCQYZYlIwWcKY0aMpCnpyRU1uUyMK86AxY5tAXvV1Sw5N7CgMyqDSHgvkhdOqJqO3yOYDCm/LxW5z9/4KuH+Y869w+6H4rwmxP34+MrlJ5KtS54fRfAAAA///LSM3JyVfIQJA6CmmZFakpCsn5KanFAA==",
  bytes: "AQAC//0AAQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyAhIiMkJSYnKCkqKywtLi8wMTIzNDU2Nzg5Ojs8PT4/QEFCQ0RFRkdISUpLTE1OT1BRUlNUVVZXWFlaW1xdXl9gYWJjZGVmZ2hpamtsbW5vcHFyc3R1dnd4eXp7fH1+f4CBgoOEhYaHiImKi4yNjo+QkZKTlJWWl5iZmpucnZ6foKGio6SlpqeoqaqrrK2ur7CxsrO0tba3uLm6u7y9vr/AwcLDxMXGx8jJysvMzc7P0NHS09TV1tfY2drb3N3e3+Dh4uPk5ebn6Onq6+zt7u/w8fLz9PX29/j5+vv8/f7///79/Pv6+fj39vX08/Lx8O/u7ezr6uno5+bl5OPi4eDf3t3c29rZ2NfW1dTT0tHQz87NzMvKycjHxsXEw8LBwL++vby7urm4t7a1tLOysbCvrq2sq6qpqKempaSjoqGgn56dnJuamZiXlpWUk5KRkI+OjYyLiomIh4aFhIOCgYB/fn18e3p5eHd2dXRzcnFwb25tbGtqaWhnZmVkY2JhYF9eXVxbWllYV1ZVVFNSUVBPTk1MS0pJSEdGRURDQkFAPz49PDs6OTg3NjU0MzIxMC8uLSwrKikoJyYlJCMiISAfHh0cGxoZGBcWFRQTEhEQDw4NDAsKCQgHBgUEAwIBAA==",
  far: "7d3LK8MBAMBxiqJ2WVrkkVYUrc02ysGB2mWTwqRWS7mIcnDRJK8Sazv8CFkr7TCWZqVtKK+dpHaYg/lZ8l7Moy0xawft4m9w1ffzj3y01zUXhwFdSu7ecei/DEeePvvL/eijertXEm+yTpfE9rTSqU5vu5BdqpvrsZ+tuGzeGdWH0yN4c8nC4zLfxk/oLdLiz1an/RHTqXH/Vrq60G3TTzZEg8vpq6Jmp1+rS3jyLKWaSqXGINbeBGL937aMONGWSsvMpteR4WhIEKX56Xjy8in8YLac1w8szj8Xz1YdDPrcasNWV6JCCBbIFdZPi2qsNZwZf1+TyxrXdx1DLrHcmLvrOJE4FZtKAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAMCfaf/Jef8L",
  large: "7cfJAcAQAACwlZS6xkHZf4TO4J/8Ep6Y3lxq62Oub5/g7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7ufvkf",
};
const inflateTests = () =>
  [
    ["Nothing", "empty"],
    ["Stored block", "stored"],
    ["Fixed codes", "fixed"],
    ["Copy that overlaps itself", "overlap"],
    ["Dynamic codes", "dynamic"],
    ["Blocks of every kind", "mixed"],
    ["All byte values", "bytes"],
    ["Copy from 32,500 bytes back", "far"],
    ["One megabyte", "large"],
  ].map(([title, key]) => {
    const text = inflateTexts[key]();
    return [title, [[[[...atob(packed[key])].map((char) => char.charCodeAt(0))], (got) => {
      if (got.length !== text.length) return `gave ${got.length} bytes instead of ${text.length}`;
      for (let i = 0; i < text.length; i++) if (got[i] !== text.charCodeAt(i)) return `gave a wrong byte at ${i}`;
      return null;
    }]]];
  });

// ---- Outline of rectangles, on a grid of size × size unit squares
function measured(rects, size, scale = 1) {
  const width = size + 3;
  const grid = new Int32Array(width * width);
  const at = (x, y) => (y + 1) * width + x + 1;
  for (const [x1, y1, x2, y2] of rects) {
    if (x1 >= x2 || y1 >= y2) continue;
    grid[at(x1, y1)]++;
    grid[at(x2, y2)]++;
    grid[at(x2, y1)]--;
    grid[at(x1, y2)]--;
  }
  for (let y = 1; y < width; y++) for (let x = 1; x < width; x++) grid[y * width + x] += grid[(y - 1) * width + x] + grid[y * width + x - 1] - grid[(y - 1) * width + x - 1];
  let area = 0;
  let perimeter = 0;
  for (let i = width; i < grid.length; i++) {
    const inside = grid[i] > 0;
    if (inside) area++;
    if (inside !== grid[i - 1] > 0) perimeter++;
    if (inside !== grid[i - width] > 0) perimeter++;
  }
  return { area: area * scale * scale, perimeter: perimeter * scale };
}
const outlineTests = () => {
  const random = randomizer(31);
  const some = (n, size, longest) => range(n, () => {
    const [x, y] = [random(size), random(size)];
    return [x, y, Math.min(size, x + random(longest)), Math.min(size, y + random(longest))];
  });
  const large = some(2000, 2000, 120);
  const moved = (rects, dx, dy) => rects.map(([a, b, c, d]) => [a + dx, b + dy, c + dx, d + dy]);
  return [
    ["None and one", [[[[]], { area: 0, perimeter: 0 }], [[[[2, 3, 7, 5]]], { area: 10, perimeter: 14 }]]],
    ["Overlap", [[[[[0, 0, 4, 4], [2, 2, 6, 6]]], { area: 28, perimeter: 24 }], [[[[0, 0, 9, 9], [2, 2, 4, 4], [0, 0, 9, 9]]], { area: 81, perimeter: 36 }]]],
    ["Shared edges vanish", [[[[[0, 0, 2, 2], [2, 0, 4, 2]]], { area: 8, perimeter: 12 }], [[[[0, 0, 2, 2], [2, 1, 4, 5]]], { area: 12, perimeter: 18 }]]],
    ["Touching corners", [[[[[0, 0, 1, 1], [1, 1, 2, 2]]], { area: 2, perimeter: 8 }]]],
    ["A hole counts", [[[[[0, 0, 6, 1], [0, 5, 6, 6], [0, 0, 1, 6], [5, 0, 6, 6]]], { area: 20, perimeter: 40 }]]],
    ["Rectangles without area", [[[[[0, 0, 0, 9], [3, 3, 8, 3], [1, 1, 2, 2]]], { area: 1, perimeter: 4 }]]],
    ["Negative and huge coordinates", [[[[[-1_000_000, -1_000_000, 1_000_000, 1_000_000], [-5, -5, 5, 5]]], { area: 4e12, perimeter: 8e6 }], [[moved([[0, 0, 4, 4], [2, 2, 6, 6]], -3, -3)], { area: 28, perimeter: 24 }]]],
    ["300 random pictures", range(300, () => {
      const rects = some(random(9), 12, 8);
      return [[moved(rects, -6, -6)], measured(rects, 12)];
    })],
    ["2,000 rectangles", [[[large.map((rect) => rect.map((value) => value * 500))], measured(large, 2000, 500)]]],
  ];
};

// ---- Chess. These counts are published and used to test chess programs:
// https://www.chessprogramming.org/Perft_Results
const chess = (title, fen, ...counts) => [title, counts.map(([depth, count]) => [[fen, depth], count])];
const chessTests = () => [
  chess("Start position", "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1", [0, 1], [1, 20], [2, 400], [3, 8902]),
  chess("Checkmate", "R5k1/5ppp/8/8/8/8/8/K7 b - - 0 1", [1, 0]),
  chess("Stalemate", "k7/2Q5/8/8/8/8/8/K7 b - - 0 1", [1, 0]),
  chess("Castling, pins and captures", "r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1", [1, 48], [2, 2039], [3, 97862]),
  chess("En passant that opens the king", "8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - - 0 1", [1, 14], [2, 191], [3, 2812], [4, 43238]),
  chess("Promotion under attack", "r3k2r/Pppp1ppp/1b3nbN/nP6/BBP1P3/q4N2/Pp1P2PP/R2Q1RK1 w kq - 0 1", [1, 6], [2, 264], [3, 9467]),
  chess("Promotion by capture", "rnbq1k1r/pp1Pbppp/2p5/8/2B5/8/PPP1NnPP/RNBQK2R w KQ - 1 8", [1, 44], [2, 1486], [3, 62379]),
  chess("Black to move, many promotions", "n1n5/PPPk4/8/8/8/8/4Kppp/5N1N b - - 0 1", [1, 24], [2, 496], [3, 9483]),
  chess("Middle game", "r4rk1/1pp1qppp/p1np1n2/2b1p1B1/2B1P1b1/P1NP1N2/1PP1QPPP/R4RK1 w - - 0 10", [1, 46], [2, 2079], [3, 89890]),
  chess("Start position, four deep", "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1", [4, 197281]),
];

export const checkedTasks = [
  ["Spreadsheet engine", "Write a JavaScript function evaluateSheet(cells) that calculates a spreadsheet. cells maps names such as A1 or AB12 to text. Return an object with the same names and their values. Text that does not start with = is a number if all of it is a decimal number such as -2.5, otherwise it stays text. A formula starts with = and may contain spaces, numbers, cell names, parentheses, + - * / ^, unary minus, the comparisons = <> < <= > >= (giving 1 or 0), and the functions SUM, MIN, MAX, COUNT and IF(condition, a, b), where 0 is false. From loosest to tightest: comparisons, + and -, * and /, unary minus, ^. So -2^2 is -4 and 2^-1 is 0.5; ^ groups from the right, the others from the left. SUM, MIN, MAX and COUNT take any number of arguments, each an expression or a range such as A1:B3. Ranges skip text and missing cells; COUNT counts numbers; MIN and MAX of nothing are 0. A missing cell used alone is 0. Errors are values: text in a calculation gives \"#VALUE!\", division by zero \"#DIV/0!\", a malformed formula or unknown function \"#ERROR!\", and a cell that needs its own value, directly or through others, \"#CYCLE!\". Whatever uses a cell with an error, also in a range, gets the same error. IF evaluates only its condition and the chosen branch, so an error or a cycle in the other branch does not matter." + CODE, "evaluateSheet", sheetTests],
  ["Regex engine", "Write a JavaScript function fullMatch(pattern, text) that returns whether a regular expression matches the whole text, without using RegExp or any built-in matching. Support literal characters, . for any character including a newline, groups ( ), alternatives | which may be empty, the repeats * + ? {n} {n,} {n,m} on a character, class or group, and classes such as [a-z_], [^0-9] with ranges and negation, where - is literal at the end and . * + are ordinary characters. A backslash escapes the next character, also in classes; \\d, \\w and \\s mean digits, ASCII word characters and whitespace, in and outside of classes. The time must not grow exponentially: (a*)*b against 2,000 letters a has to finish well within a second." + CODE, "fullMatch", regexTests],
  ["Shortest diff", "Write a JavaScript function diff(oldLines, newLines) that compares two arrays of strings. Return an array of [mark, line] pairs, where the mark is \" \" for a kept line, \"-\" for a removed line and \"+\" for an added line. Without the added lines it must be exactly the old text, and without the removed lines exactly the new text. The number of removed and added lines together must be the smallest possible. Between two kept lines, all removed lines come before all added lines. It must handle 50,000 lines with 40 changes within a few seconds and without a table of all line pairs." + CODE, "diff", diffTests],
  ["Sudoku solver", "Write a JavaScript function solveSudoku(grid) for a 9 × 9 Sudoku given as a string of 81 characters, row by row, with digits 1 to 9 and a dot for each empty cell. Return the solution as a string of 81 digits if there is exactly one, \"none\" if there is no solution, also when the given digits already contradict each other, and \"multiple\" if there is more than one. Every grid must take less than a second, including an empty grid, puzzles with 17 givens and puzzles designed to make simple backtracking slow." + CODE, "solveSudoku", sudokuTests],
  ["Cron schedule", "Write a JavaScript function nextRuns(expression, from, count) that returns the next count run times of a cron expression as an array of strings such as \"2026-03-01T09:05:00Z\", all in UTC and all strictly later than from, which is a string in the same format. The five fields are minute, hour, day of month, month and day of week. A field is a comma-separated list of: *, a value, a range a-b, or one of these with a step: */n, a-b/n, and a/n, which means from a to the highest value. Months may be written JAN to DEC and weekdays SUN to SAT, in upper or lower case. For weekdays, 0 and 7 are both Sunday, so 5-7 is Friday to Sunday. L as the day of month is the last day of the month. If neither the day-of-month nor the day-of-week field starts with *, a day matches when either field matches; otherwise both must match, so with */10 as the day of month, both must match. Skip dates that do not exist and get leap years right, including 2100. Return an empty array for an expression that can never run, such as 0 0 30 2 *, without taking long." + CODE, "nextRuns", cronTests],
  ["SQL engine", "Write a JavaScript function query(sql, tables) that runs one SELECT statement. tables maps table names to arrays of row objects. Return an array of rows, each an array of the selected values in order. Support: SELECT expressions with an optional AS alias; FROM a table with an optional alias, with or without AS; any number of JOIN and LEFT JOIN with ON; WHERE; GROUP BY; HAVING; ORDER BY several expressions or select aliases with ASC or DESC; LIMIT with optional OFFSET. Expressions have columns (name or alias.name), numbers, strings in single quotes with '' for a quote, NULL, parentheses, + - * /, = <> < <= > >=, IS NULL, IS NOT NULL, IN and NOT IN with a list, BETWEEN and NOT BETWEEN, LIKE and NOT LIKE with % and _ (case-sensitive), NOT, AND, OR with the usual precedence, and the aggregates COUNT(*), COUNT(x), COUNT(DISTINCT x), SUM, AVG, MIN, MAX, also inside larger expressions. Keywords, table names and column names ignore case. Follow SQL's three-valued logic: a calculation or comparison with NULL is NULL, also in IN and NOT IN lists, and WHERE, ON and HAVING keep only what is true. Aggregates skip NULL; over no values COUNT is 0 and the others are NULL. Aggregates without GROUP BY always give one row. GROUP BY puts NULLs into one group. NULL sorts before everything else, so it comes last with DESC. Rows that sort equal keep their order, and joins go through the left rows first, then the right rows, in table order." + CODE, "query", sqlTests],
  ["Exact decimals", "Write a JavaScript function exactDecimal(expression) that calculates without any rounding and returns the result as a string. The expression may contain spaces, whole numbers and decimals of any length, repeating decimals with the repeating digits in parentheses such as 0.1(6) for 1/6, parentheses around parts, + - * /, unary minus, and ^ with a whole-number exponent that may be negative. ^ groups from the right and binds tighter than unary minus, so -2^2 is -4 and 2^-2 is 0.25; 0^0 is 1. Write a whole result without a point, a finite decimal without trailing zeros, and a repeating decimal with the shortest repeating part, starting as early as possible, in parentheses: 1/3 is 0.(3), 1/12 is 0.08(3), 0.(9) is 1. Never return -0. If there is a division by zero anywhere, return \"undefined\". Periods of 10,000 digits must take less than a second." + CODE, "exactDecimal", decimalTests],
  ["Assignment problem", "Write a JavaScript function assign(cost) that solves the assignment problem. cost is an array of rows with whole numbers, which may be negative, and there are at least as many columns as rows. null marks a cell that is not allowed. Give every row its own column so that the total cost is the smallest possible, and return an array with the column index for each row. Return null if there is no way to give every row an allowed column of its own, and an empty array if there are no rows. A table of 300 × 300 must take less than two seconds." + CODE, "assign", assignTests],
  ["Lisp interpreter", "Write a JavaScript function runLisp(source) that runs a small Lisp program and returns an array of the lines it prints. Values are whole numbers, #t, #f, symbols, lists and functions. Special forms: quote and its short form ', if, cond with else, define for variables and for functions as (define (f a b) ...), lambda, let, begin, set!, and, or. Bodies may have several expressions and inner defines; the last value counts. Built-in functions: + - * with any number of arguments, where (- 5) is -5 and (+) is 0, quotient and remainder rounding towards zero, = < > <= >= with two arguments, cons, car, cdr, list, null?, eq?, not, print. print adds one line and returns its value: numbers as usual, #t, #f, symbols by name, lists as (1 (2 3) x), the empty list as (), and a quoted form inside a list as (quote a). Only #f is false; 0 and () are true. and and or return the deciding value; (and) is #t and (or) is #f. Scope is lexical, closures keep their variables, let evaluates its values outside the new scope, and programs may redefine built-in functions. Comments run from ; to the end of the line. Using or setting a name that is not defined stops the program and adds the last line \"error: undefined NAME\". Calls in tail position, also through if, cond, let, begin, and, or, must not use up the stack: a loop of 1,000,000 calls has to work and take only a few seconds." + CODE, "runLisp", lispTests],
  ["Inflate", "Write a JavaScript function inflate(bytes) that decompresses raw DEFLATE data (RFC 1951, without a zlib or gzip header). bytes is an array of numbers from 0 to 255. Return the decompressed bytes as an array or a Uint8Array. Support stored blocks, fixed Huffman codes, dynamic Huffman codes including repeated code lengths that run from the literal codes into the distance codes, several blocks in a row, copies that overlap themselves, distances up to 32,768 and an output of one megabyte in less than two seconds. Do not use DecompressionStream or any library." + CODE, "inflate", inflateTests],
  ["Outline of rectangles", "Write a JavaScript function outline(rects) that returns { area, perimeter } for the union of axis-parallel rectangles. Each one is [x1, y1, x2, y2] with whole numbers from -1,000,000 to 1,000,000, x1 <= x2 and y1 <= y2. Overlapping parts count once. The perimeter is the total length of the border between covered and uncovered area, including the borders of holes; an edge that two rectangles share from both sides is not a border. Rectangles without area count for nothing. 2,000 rectangles must take less than three seconds." + CODE, "outline", outlineTests],
  ["Chess move counter", "Write a JavaScript function countMoves(fen, depth) that returns how many different sequences of legal chess moves of exactly the given length there are from a position in FEN, known as perft. Depth 0 is 1. Follow all rules for legal moves: pins, checks, castling with its rights and attacked squares, also when a rook is captured on its home square, en passant including the case where it would expose the king, and promotion to queen, rook, bishop or knight, each counted as its own move. Ignore draws by repetition, by the 50-move rule and by lack of material. Counting 200,000 sequences must take less than five seconds." + CODE, "countMoves", chessTests],
];
