using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;

namespace EgressView.Agent.Ui;

/// An expander whose button carries the name given to the expander.
///
/// The button inside the template is what the keyboard reaches, and it reads
/// out the header alone. In a list that is the same words on every row.
public sealed class NamedExpander : Expander
{
    public override void OnApplyTemplate()
    {
        base.OnApplyTemplate();
        if (GetTemplateChild("HeaderSite") is FrameworkElement button)
            button.SetBinding(AutomationProperties.NameProperty, new System.Windows.Data.Binding { Source = this, Path = new PropertyPath(AutomationProperties.NameProperty) });
    }
}
