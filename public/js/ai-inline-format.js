// Show the **bold** spans of an AI answer as bold.
//
// Models write Markdown, and raw `**` made answers hard to scan. Only bold is
// rendered, and only through text nodes and <strong>; nothing is parsed as
// HTML. An answer quotes device, host and destination names that anyone on
// the network can choose, so none of it may be read as markup.

const BOLD = /\*\*([^*\n]*[^*\s][^*\n]*)\*\*/g;

/** Split `text` into plain and bold runs. Unpaired `**` stays as written. */
function inlineSegments(text) {
  const value = String(text ?? '');
  const segments = [];
  let last = 0;
  for (const match of value.matchAll(BOLD)) {
    if (match.index > last) segments.push({ bold: false, text: value.slice(last, match.index) });
    segments.push({ bold: true, text: match[1] });
    last = match.index + match[0].length;
  }
  if (last < value.length || segments.length === 0) segments.push({ bold: false, text: value.slice(last) });
  return segments;
}

/** One run as text nodes, with a button over each marked part of it. */
function markedNodes(doc, run, runStart, marks) {
  const nodes = [];
  let at = 0;
  for (const mark of marks) {
    const start = Math.max(mark.start - runStart, at);
    const end = Math.min(mark.end - runStart, run.length);
    if (end <= start) continue;
    if (start > at) nodes.push(doc.createTextNode(run.slice(at, start)));
    const button = doc.createElement('button');
    button.type = 'button';
    button.className = mark.className;
    button.title = mark.title;
    button.textContent = run.slice(start, end);
    button.addEventListener('click', mark.onClick);
    nodes.push(button);
    at = end;
  }
  if (at < run.length) nodes.push(doc.createTextNode(run.slice(at)));
  return nodes;
}

/**
 * Replace `element`'s content with `text`, its **…** runs in <strong>.
 * `marks` name parts of `text` to press: positions, in order, not overlapping.
 */
function renderInlineFormatted(element, text, marks = []) {
  const doc = element.ownerDocument;
  if (marks.length) {
    let start = 0;
    element.replaceChildren(...inlineSegments(text).flatMap(segment => {
      const runStart = start + (segment.bold ? 2 : 0);
      start = runStart + segment.text.length + (segment.bold ? 2 : 0);
      const nodes = markedNodes(doc, segment.text, runStart, marks);
      if (!segment.bold) return nodes;
      const strong = doc.createElement('strong');
      strong.append(...nodes);
      return [strong];
    }));
    return;
  }
  element.replaceChildren(...inlineSegments(text).map(segment => {
    if (!segment.bold) return doc.createTextNode(segment.text);
    const strong = doc.createElement('strong');
    strong.textContent = segment.text;
    return strong;
  }));
}

export { inlineSegments, renderInlineFormatted };
