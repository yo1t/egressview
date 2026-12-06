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

/** Replace `element`'s content with `text`, its **…** runs in <strong>. */
function renderInlineFormatted(element, text) {
  const doc = element.ownerDocument;
  element.replaceChildren(...inlineSegments(text).map(segment => {
    if (!segment.bold) return doc.createTextNode(segment.text);
    const strong = doc.createElement('strong');
    strong.textContent = segment.text;
    return strong;
  }));
}

export { inlineSegments, renderInlineFormatted };
