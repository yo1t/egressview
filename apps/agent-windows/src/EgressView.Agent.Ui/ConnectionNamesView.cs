using System.Globalization;
using System.Text.Json;

namespace EgressView.Agent.Ui;

/// What the service says about reading names from connections (P3-227).
/// <param name="Available">False from a service that does not know the setting.</param>
internal sealed record ConnectionNamesView(bool Available, bool Enabled, string State, string? Failure, long Read)
{
    public static readonly ConnectionNamesView Off = new(false, false, "off", null, 0);

    public static ConnectionNamesView From(JsonElement status) =>
        !status.TryGetProperty("connectionNames", out var names) || names.ValueKind != JsonValueKind.Object ? Off
            : new(true, names.GetProperty("enabled").GetBoolean(), names.GetProperty("state").GetString() ?? "off",
                names.TryGetProperty("failure", out var failure) ? failure.GetString() : null, names.GetProperty("read").GetInt64());

    public bool Failed => Enabled && State == "unavailable";

    public string Text(bool readsNames) => !Enabled ? string.Empty
        : !readsNames ? LocalizationManager.Text("ConnectionNamesWaits")
        : State switch
        {
            "reading" => string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("ConnectionNamesReading"), Read),
            "starting" => LocalizationManager.Text("ConnectionNamesStarting"),
            "unavailable" when Failure == "not-in-this-windows" => LocalizationManager.Text("ConnectionNamesNotInWindows"),
            "unavailable" => LocalizationManager.Text("ConnectionNamesUnavailable") + (Failure is null ? string.Empty : $" ({Failure})"),
            _ => LocalizationManager.Text("ConnectionNamesPaused"),
        };
}
