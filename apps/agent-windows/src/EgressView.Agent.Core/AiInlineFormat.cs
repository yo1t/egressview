namespace EgressView.Agent.Core;

/// Shows the **bold** runs of an AI answer as bold, by the same rule as the
/// Hub (#1000) and the Mac Agent (#1001).
///
/// Models write Markdown, and raw `**` made answers hard to scan. Only bold is
/// honoured. Nothing else is read as markup -- not links, not HTML -- because
/// answers quote device, host and destination names that anyone on the
/// network can choose.
public static class AiInlineFormat
{
    public readonly record struct Segment(string Text, bool Bold);

    /// Splits `text` into plain and bold runs. An unpaired or empty `**`, and
    /// a run that would cross a line, stay as written.
    public static IReadOnlyList<Segment> Segments(string text)
    {
        var result = new List<Segment>();
        var plain = new System.Text.StringBuilder();
        var at = 0;
        while (true)
        {
            var open = text.IndexOf("**", at, StringComparison.Ordinal);
            if (open < 0) break;
            var close = text.IndexOf("**", open + 2, StringComparison.Ordinal);
            if (close < 0) break;
            var inner = text[(open + 2)..close];
            var valid = inner.Length > 0 && !inner.Contains('*') && !inner.Contains('\n') && !inner.Contains('\r')
                && inner.Any(character => !char.IsWhiteSpace(character));
            if (valid)
            {
                plain.Append(text, at, open - at);
                if (plain.Length > 0) result.Add(new Segment(plain.ToString(), false));
                plain.Clear();
                result.Add(new Segment(inner, true));
                at = close + 2;
            }
            else
            {
                // Keep the first `*` as text and look again from the next one,
                // so "x****y" or "a ** b **\nc" stay as written.
                plain.Append(text, at, open + 1 - at);
                at = open + 1;
            }
        }
        plain.Append(text, at, text.Length - at);
        if (plain.Length > 0 || result.Count == 0) result.Add(new Segment(plain.ToString(), false));
        return result;
    }
}
