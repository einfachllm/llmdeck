// Finding the web page (or SVG drawing) in an answer while it is still arriving.

const START = /^[ \t]*(?:```[ \t]*(?:html|svg|xml)\b[^\n]*\n|(?=<(?:!doctype html|html[\s>]|svg[\s>])))/im;

/**
 * The page in `content` so far, or null: `{ html, done }`. While the answer grows,
 * each `html` starts with the one before, so only what is new has to be passed on.
 */
export function findPage(content, finished) {
  const start = START.exec(content);
  if (!start) return null;
  const rest = content.slice(start.index + start[0].length);
  const bareDrawing = !start[0].includes("`") && /^<svg/i.test(rest);
  const end = rest.search(bareDrawing ? /(?<=<\/svg>)/i : /^[ \t]*```|(?<=<\/html>)/im);
  if (end >= 0) return { html: rest.slice(0, end), done: true };
  // The last line may turn out to be the closing fence.
  return { html: finished ? rest : rest.replace(/\n[ \t]*`{0,2}$/, ""), done: finished };
}

/** Whether there is anything to see yet: styles and the head alone are a blank page. */
export function hasContent(html) {
  const hidden =
    /<!--[\s\S]*?(?:-->|$)|<(style|script|title)\b[\s\S]*?(?:<\/\1\s*>|$)|<\/?(?:!doctype|html|head|meta|link|base|body)\b[^>]*(?:>|$)|<[^>]*$/gi;
  return /\S/.test(html.replace(hidden, ""));
}
