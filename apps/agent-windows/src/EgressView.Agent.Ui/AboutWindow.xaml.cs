using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Documents;

namespace EgressView.Agent.Ui;

public partial class AboutWindow : Window
{
    internal const string Copyright = "Copyright © 2024-2026 Yoichi Takizawa";
    private const string Homepage = "https://www.egressview.com/";
    private const string Source = "https://github.com/yo1t/egressview";

    private readonly string copyText;

    internal AboutWindow(AgentBuildIdentity ui, AgentBuildIdentity? service)
    {
        InitializeComponent();
        UiVersion.Text = ui.Version;
        UiBuild.Text = ui.Detail;
        ServiceVersion.Text = service?.Version ?? LocalizationManager.Text("Unavailable");
        ServiceBuild.Text = service?.Detail ?? LocalizationManager.Text("ServiceUnavailableAbout");
        ProductDetails.Text = string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("AboutProductFormat"),
            "EgressView Agent", "EgressView", RuntimeInformation.ProcessArchitecture.ToString().ToLowerInvariant());
        // Each language to the page in it.
        var japanese = LocalizationManager.EffectiveLanguage == "ja";
        AddLink("AboutWebsite", "www.egressview.com", Homepage + (japanese ? "index.ja.html" : ""));
        AddLink("AboutSourceCode", "github.com/yo1t/egressview", Source);
        AddLink("AboutLicense", "GNU AGPL v3.0", Source + (japanese ? "/blob/main/README.ja.md#%E3%83%A9%E3%82%A4%E3%82%BB%E3%83%B3%E3%82%B9" : "#license"));
        ProductDetails.Inlines.Add(new Run("\n" + LocalizationManager.Text("AboutCommercialLicense") + "\n" + Copyright));
        LicenseText.Text = ReadResource("Resources/LICENSE.txt");
        NoticesText.Text = ReadResource("Resources/THIRD_PARTY_NOTICES.md");
        copyText = $"EgressView Agent for Windows\r\nUI: {ui.Version} ({ui.Detail})\r\nService: {(service is null ? "unavailable" : $"{service.Version} ({service.Detail})")}\r\nArchitecture: {RuntimeInformation.ProcessArchitecture.ToString().ToLowerInvariant()}";
    }

    private void AddLink(string label, string text, string address)
    {
        var link = new Hyperlink(new Run(text)) { NavigateUri = new Uri(address) };
        link.SetResourceReference(TextElement.ForegroundProperty, "AccentBrush");
        // What a screen reader says of a link on its own: "GNU AGPL v3.0"
        // alone does not say where it leads.
        System.Windows.Automation.AutomationProperties.SetName(link, $"{LocalizationManager.Text(label)}: {text}");
        link.RequestNavigate += (_, e) =>
        {
            try { Process.Start(new ProcessStartInfo(e.Uri.AbsoluteUri) { UseShellExecute = true }); }
            catch (Exception) { /* No browser: the address is on the screen. */ }
            e.Handled = true;
        };
        ProductDetails.Inlines.Add(new Run($"\n{LocalizationManager.Text(label)}: "));
        ProductDetails.Inlines.Add(link);
    }

    internal static AgentBuildIdentity CurrentUi()
    {
        var assembly = typeof(AboutWindow).Assembly;
        var version = assembly.GetName().Version?.ToString(3) ?? "unknown";
        var build = assembly.GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion ?? version;
        return new(version, build);
    }

    private static string ReadResource(string path)
    {
        var info = System.Windows.Application.GetResourceStream(new Uri($"/{typeof(AboutWindow).Assembly.GetName().Name};component/{path}", UriKind.Relative));
        if (info is null) return "Unavailable";
        using var reader = new StreamReader(info.Stream);
        return reader.ReadToEnd();
    }

    private void CopyVersion_Click(object sender, RoutedEventArgs e)
    {
        System.Windows.Clipboard.SetText(copyText);
    }
}

internal sealed record AgentBuildIdentity(string Version, string Detail);
