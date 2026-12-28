// Small apps whose answers are tested in use: [name, prompt, tests].
// The prompt names every id the tests rely on, and the tests are shown before the
// build, so nothing about them is hidden. A test is [title, run, width]: `run` gets
// the helpers of apptest.js, runs inside the finished page and returns what is
// wrong, or nothing. It is sent there as text, so it must not use anything from
// this file. `width` is that of the page, 1280 unless given.
import { RULES } from "./tasks.mjs";

const noErrors = ["Starts without errors", async ({ errors, wait }) => {
  await wait(300);
  return errors[0];
}];
const fitsPhone = ["Fits a phone screen", async ({ wait }) => {
  await wait(100);
  const over = document.documentElement.scrollWidth - innerWidth;
  return over > 1 ? `The page is ${over} px wider than the screen` : undefined;
}, 390];

/** For any page without tests of its own. */
export const pageTests = [
  noErrors,
  ["Shows something", async () => (document.body.innerText.trim() || document.querySelector("svg, canvas, img") ? undefined : "The page is empty")],
  ["Buttons and fields have a name", async () => {
    const named = (el) => el.innerText?.trim() || el.value || el.ariaLabel || el.title || el.placeholder || el.labels?.length || el.getAttribute("aria-labelledby") || el.querySelector("[aria-label], title, img[alt]");
    const bare = [...document.querySelectorAll("button, input:not([type=hidden]), select, textarea")].filter((el) => !named(el));
    return bare.length ? `${bare.length} without a name` : undefined;
  }],
  fitsPhone,
];

export const appTasks = [
  ["Expense splitter", "Build an app that splits shared expenses evenly. A form has a text field with id \"person\", a number field with id \"amount\" and a button with id \"add\" that adds the expense and empties both fields. The element with id \"list\" starts empty and gets one direct child per expense, showing its person and amount, with a button of class \"remove\" that deletes it. Id \"total\" shows only the sum, id \"share\" only the sum divided by the number of different people, both with two decimals such as 12.50, and 0.00 without expenses. The same name counts as one person, also in other upper or lower case. An expense without a name or with an amount that is not above 0 is not added. Start without sample data. It must work on a phone 390 px wide." + RULES, [
    noErrors,
    ["Adds an expense to the list", async ({ $, add }) => {
      await add({ person: "Ann", amount: "30" });
      const { children, innerText } = $("list");
      return children.length !== 1 ? `The list has ${children.length} entries instead of 1` : /Ann/.test(innerText) && /30/.test(innerText) ? undefined : "The entry lacks the name or the amount";
    }],
    ["Adds up the total", async ({ add, shows }) => {
      await add({ person: "Ann", amount: "30" });
      await add({ person: "Ben", amount: "12.5" });
      return shows("total", "42.50");
    }],
    ["Counts a person once", async ({ add, shows }) => {
      await add({ person: "Ann", amount: "30" });
      await add({ person: "Ben", amount: "10" });
      await add({ person: "ann", amount: "20" });
      return shows("share", "30.00");
    }],
    ["Refuses a missing name and amounts of 0 or less", async ({ $, add }) => {
      await add({ person: "", amount: "5" });
      await add({ person: "Ann", amount: "0" });
      await add({ person: "Ann", amount: "-5" });
      return $("list").children.length ? "An invalid expense was added" : undefined;
    }],
    ["Removes an expense", async ({ $, add, click, shows }) => {
      await add({ person: "Ann", amount: "30" });
      await add({ person: "Ben", amount: "10" });
      await click($("list").querySelector(".remove"));
      return $("list").children.length !== 1 ? "The expense is still there" : /Ben/.test($("list").innerText) ? shows("total", "10.00") : "The wrong expense was removed";
    }],
    fitsPhone,
  ]],
  ["To-do list", "Build a to-do list app. A text field with id \"new\" and a button with id \"add\" add a task and empty the field; the Enter key does the same. The element with id \"list\" starts empty and has one direct child per visible task, with its text, a checkbox that marks it done and a button of class \"remove\" that deletes it. Id \"left\" shows only the number of tasks not done. Buttons with the ids \"all\", \"open\" and \"done\" choose which tasks the list shows; the others are taken out of it. Text that is empty or only spaces is not added. Start without sample tasks. It must work on a phone 390 px wide." + RULES, [
    noErrors,
    ["Adds a task by button and by Enter", async ({ $, add, type, press }) => {
      await add({ new: "Buy milk" });
      await type("new", "Call Ben");
      await press("new", "Enter");
      const { children, innerText } = $("list");
      return children.length !== 2 ? `The list has ${children.length} entries instead of 2` : /Buy milk/.test(innerText) && /Call Ben/.test(innerText) ? undefined : "A text is missing";
    }],
    ["Ignores empty text", async ({ $, add }) => {
      await add({ new: "" });
      await add({ new: "   " });
      return $("list").children.length ? "An empty task was added" : undefined;
    }],
    ["Counts the open tasks", async ({ $, add, click, shows }) => {
      await add({ new: "One" });
      await add({ new: "Two" });
      await click($("list").querySelector("input[type=checkbox]"));
      return shows("left", "1");
    }],
    ["Filters open and done tasks", async ({ $, add, click }) => {
      await add({ new: "One" });
      await add({ new: "Two" });
      const row = [...$("list").children].find((el) => /One/.test(el.innerText));
      await click(row.querySelector("input[type=checkbox]"));
      const seen = async (id) => (await click(id), [...$("list").children].map((el) => /One|Two/.exec(el.innerText)?.[0]).sort().join());
      for (const [id, expected] of [["open", "Two"], ["done", "One"], ["all", "One,Two"]]) {
        const got = await seen(id);
        if (got !== expected) return `"${id}" shows ${got || "nothing"} instead of ${expected}`;
      }
    }],
    ["Removes a task", async ({ $, add, click }) => {
      await add({ new: "One" });
      await click($("list").querySelector(".remove"));
      return $("list").children.length ? "The task is still there" : undefined;
    }],
    fitsPhone,
  ]],
  ["Tic-tac-toe", "Build a tic-tac-toe game for two players on one screen. The nine fields are buttons with the ids \"cell-0\" to \"cell-8\", row by row, empty at first and then showing only X or O. X starts and the players take turns. Id \"status\" shows \"X to move\", \"O to move\", \"X wins\", \"O wins\" or \"Draw\". A taken field cannot be changed, and after the end no field can be played. A button with id \"restart\" starts a new game with X to move. Highlight the winning line. It must work on a phone 390 px wide." + RULES, [
    noErrors,
    ["X starts, then the players take turns", async ({ click, shows }) => {
      const first = shows("status", "X to move");
      await click("cell-4");
      const second = shows("status", "O to move");
      await click("cell-0");
      return first || second || shows("cell-4", "X") || shows("cell-0", "O") || shows("status", "X to move");
    }],
    ["A taken field stays as it is", async ({ click, shows }) => {
      await click("cell-4");
      await click("cell-4");
      return shows("cell-4", "X") || shows("status", "O to move");
    }],
    ["Finds a win in all 8 lines", async ({ click, shows }) => {
      for (const line of [[0, 1, 2], [3, 4, 5], [6, 7, 8], [0, 3, 6], [1, 4, 7], [2, 5, 8], [0, 4, 8], [2, 4, 6]]) {
        const others = [0, 1, 2, 3, 4, 5, 6, 7, 8].filter((i) => !line.includes(i));
        for (const i of [line[0], others[0], line[1], others[1], line[2]]) await click(`cell-${i}`, 10);
        const problem = shows("status", "X wins");
        if (problem) return `Fields ${line.join(", ")}: ${problem}`;
        await click("restart", 10);
      }
    }],
    ["Ends in a draw", async ({ click, shows }) => {
      for (const i of [0, 1, 2, 4, 3, 5, 7, 6, 8]) await click(`cell-${i}`, 60);
      return shows("status", "Draw");
    }],
    ["No moves after the end, then a new game", async ({ click, shows }) => {
      for (const i of [0, 3, 1, 4, 2, 5]) await click(`cell-${i}`, 60);
      const after = shows("cell-5", "") || shows("status", "X wins");
      await click("restart");
      return after || shows("cell-0", "") || shows("status", "X to move");
    }],
    fitsPhone,
  ]],
];
