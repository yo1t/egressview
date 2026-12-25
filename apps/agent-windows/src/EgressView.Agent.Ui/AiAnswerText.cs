using System.Windows;
using System.Windows.Controls;
using System.Windows.Documents;
using EgressView.Agent.Core;

namespace EgressView.Agent.Ui;

/// Fills a TextBlock with a conversation message: an AI answer with its
/// **bold** runs in bold (AiInlineFormat), anything else exactly as written.
///
/// Built from Run and Bold only. Nothing in the text is parsed as XAML or as a
/// link, because answers quote names anyone on the network can choose. The
/// person's own question is shown exactly as typed.
internal static class AiAnswerText
{
    internal static readonly DependencyProperty MessageProperty = DependencyProperty.RegisterAttached(
        "Message", typeof(AiMessageRow), typeof(AiAnswerText), new PropertyMetadata(null, Changed));

    internal static AiMessageRow? GetMessage(DependencyObject element) => (AiMessageRow?)element.GetValue(MessageProperty);
    internal static void SetMessage(DependencyObject element, AiMessageRow? value) => element.SetValue(MessageProperty, value);

    private static void Changed(DependencyObject element, DependencyPropertyChangedEventArgs e)
    {
        if (element is not TextBlock block) return;
        block.Inlines.Clear();
        if (e.NewValue is not AiMessageRow row) return;
        if (!row.IsAnswer)
        {
            block.Inlines.Add(new Run(row.Body));
            return;
        }
        Fill(block, row.Body);
    }

    internal static void Fill(TextBlock block, string text)
    {
        foreach (var segment in AiInlineFormat.Segments(text))
            block.Inlines.Add(segment.Bold ? new Bold(new Run(segment.Text)) : new Run(segment.Text));
    }
}
