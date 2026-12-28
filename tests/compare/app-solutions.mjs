// A correct answer for each app task, and typical slips its tests have to notice:
// [what is right, what a model might write instead]. The demo servers use both.
const page = (title, style, body, script) => `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title></head>
<body>
<style>*{box-sizing:border-box}body{margin:0 auto;max-width:900px;padding:40px 24px;font:20px/1.5 system-ui,sans-serif;color:#1c1e21;background:#f6f7f8}h1{font-size:44px;margin:0 0 24px}button{font:inherit;padding:10px 20px;border:0;border-radius:8px;background:#1c1e21;color:#fff;cursor:pointer}input{font:inherit;padding:10px 14px;border:1px solid #c4c8cd;border-radius:8px;min-width:0}</style>
<h1>${title}</h1>
<style>${style}</style>
${body}
<script>
${script.trim()}
</script>
</body>
</html>`;
const ROWS =
  "form{display:flex;flex-wrap:wrap;gap:12px;margin-bottom:24px}form input{flex:1 1 160px}#list>div{display:flex;align-items:center;gap:16px;padding:12px 16px;margin-bottom:8px;background:#fff;border-radius:8px}#list button{margin-left:auto;background:#e6e8ea;color:#1c1e21}";

export const appSolutions = {
  "Expense splitter": page(
    "Expense splitter",
    `${ROWS}.sums{display:flex;gap:40px;margin-bottom:24px}.sums b{display:block;font-size:36px}`,
    `<form id="form"><input id="person" placeholder="Person" aria-label="Person"><input id="amount" type="number" step="0.01" placeholder="Amount" aria-label="Amount"><button id="add">Add</button></form>
<div class="sums"><div>Total<b id="total">0.00</b></div><div>Each pays<b id="share">0.00</b></div></div>
<div id="list"></div>`,
    `const $ = (id) => document.getElementById(id);
let expenses = [];
function show() {
  const total = expenses.reduce((sum, { amount }) => sum + amount, 0);
  const people = new Set(expenses.map(({ person }) => person.toLowerCase())).size;
  $("total").textContent = total.toFixed(2);
  $("share").textContent = (people ? total / people : 0).toFixed(2);
  $("list").replaceChildren(...expenses.map((expense) => {
    const row = document.createElement("div");
    const remove = Object.assign(document.createElement("button"), { className: "remove", textContent: "Remove" });
    remove.onclick = () => { expenses = expenses.filter((other) => other !== expense); show(); };
    row.append(expense.person + "  " + expense.amount.toFixed(2), remove);
    return row;
  }));
}
$("form").noValidate = true;
$("form").onsubmit = (event) => {
  event.preventDefault();
  const person = $("person").value.trim(), amount = Number($("amount").value);
  if (!person || !(amount > 0)) return;
  expenses.push({ person, amount });
  event.target.reset();
  show();
};`,
  ),
  "To-do list": page(
    "To-do list",
    `${ROWS}nav{display:flex;gap:8px;align-items:center;margin-bottom:24px}nav button{background:#e6e8ea;color:#1c1e21}nav span{margin-left:auto}`,
    `<form id="form"><input id="new" placeholder="What needs doing?" aria-label="New task"><button id="add">Add</button></form>
<nav><button id="all">All</button><button id="open">Open</button><button id="done">Done</button><span><b id="left">0</b> left</span></nav>
<div id="list"></div>`,
    `const $ = (id) => document.getElementById(id);
let tasks = [], filter = "all";
function show() {
  $("left").textContent = tasks.filter((task) => !task.done).length;
  $("list").replaceChildren(...tasks.filter((task) => filter === "all" || task.done === (filter === "done")).map((task) => {
    const row = document.createElement("div");
    const box = Object.assign(document.createElement("input"), { type: "checkbox", checked: task.done, ariaLabel: "Done" });
    const remove = Object.assign(document.createElement("button"), { className: "remove", textContent: "Remove" });
    box.onchange = () => { task.done = box.checked; show(); };
    remove.onclick = () => { tasks = tasks.filter((other) => other !== task); show(); };
    row.append(box, task.text, remove);
    return row;
  }));
}
for (const id of ["all", "open", "done"]) $(id).onclick = () => { filter = id; show(); };
$("form").onsubmit = (event) => {
  event.preventDefault();
  const text = $("new").value.trim();
  if (!text) return;
  tasks.push({ text, done: false });
  $("new").value = "";
  show();
};`,
  ),
  "Tic-tac-toe": page(
    "Tic-tac-toe",
    "#board{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;max-width:420px;margin-bottom:24px}#board button{aspect-ratio:1;font-size:64px;font-weight:700;background:#fff;color:#1c1e21;padding:0;line-height:1}#board .win{background:#cfe3d4}p{font-size:26px}",
    `<p id="status">X to move</p>
<div id="board">${Array.from({ length: 9 }, (_, i) => `<button id="cell-${i}" aria-label="Field ${i + 1}"></button>`).join("")}</div>
<button id="restart">New game</button>`,
    `const $ = (id) => document.getElementById(id);
const lines = [[0,1,2],[3,4,5],[6,7,8],[0,3,6],[1,4,7],[2,5,8],[0,4,8],[2,4,6]];
const cells = Array.from({ length: 9 }, (_, i) => $("cell-" + i));
let turn = "X", over = false;
cells.forEach((cell) => {
  cell.onclick = () => {
    if (over || cell.textContent) return;
    cell.textContent = turn;
    const line = lines.find((line) => line.every((i) => cells[i].textContent === turn));
    const full = cells.every((other) => other.textContent);
    over = Boolean(line) || full;
    if (line) for (const i of line) cells[i].className = "win";
    if (!over) turn = turn === "X" ? "O" : "X";
    $("status").textContent = line ? turn + " wins" : full ? "Draw" : turn + " to move";
  };
});
$("restart").onclick = () => {
  turn = "X";
  over = false;
  for (const cell of cells) { cell.textContent = ""; cell.className = ""; }
  $("status").textContent = "X to move";
};`,
  ),
};

export const appSlips = {
  "Expense splitter": [
    ["person.toLowerCase()", "person"],
    ["|| !(amount > 0)", ""],
    ["other !== expense", "other === expense"],
    ["total.toFixed(2)", "total"],
    ["max-width:900px", "width:900px"],
    ["let expenses = [];", "let expenses = []; missing();"],
  ],
  "To-do list": [
    ['.value.trim();\n  if (!text) return;', ".value;\n  if (!text) return;"],
    ["task.done = box.checked; show();", "task.done = box.checked;"],
    ['filter === "done")', 'filter !== "done")'],
    ["other !== task", "other"],
    ['<form id="form">', '<form id="form" onkeydown="if (event.key === \'Enter\') event.preventDefault()">'],
  ],
  "Tic-tac-toe": [
    [",[2,4,6]", ""],
    ["over || cell.textContent", "over"],
    ["over || cell.textContent", "cell.textContent"],
    [': full ? "Draw"', ': full ? "Game over"'],
    ['cell.textContent = ""; cell.className', "cell.className"],
  ],
};
