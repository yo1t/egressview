using System.Text.Json;

namespace EgressView.Agent.Core;

/// When each model first answered. AWS may answer a third-party model a first
/// time and refuse it from then on, until an administrator has enabled it, so
/// one answer does not prove that the model can be used. As on the Mac.
public sealed class BedrockFirstUse
{
    /// How long AWS says enabling a model can take.
    public static readonly TimeSpan Settling = TimeSpan.FromMinutes(15);

    /// By account and model, in seconds since 1970.
    private readonly Dictionary<string, long> firstAnswers;

    private BedrockFirstUse(Dictionary<string, long> firstAnswers) => this.firstAnswers = firstAnswers;

    /// Anything that cannot be read counts as nothing kept.
    public static BedrockFirstUse Parse(string? kept)
    {
        try { return new(string.IsNullOrEmpty(kept) ? [] : JsonSerializer.Deserialize<Dictionary<string, long>>(kept) ?? []); }
        catch (JsonException) { return new([]); }
    }

    public override string ToString() => firstAnswers.Count == 0 ? "" : JsonSerializer.Serialize(firstAnswers);

    /// Enabling covers every Region, so `jp.X` and `us.X` are one model.
    /// Null for Amazon's own models, which need no enabling.
    private static string? Key(string account, string model) =>
        BedrockCatalog.Split(model).Model is var name && name.StartsWith("amazon.", StringComparison.Ordinal) ? null : $"{account}/{name}";

    public void Answered(string account, string model, DateTimeOffset now)
    {
        if (Key(account, model) is { } key) firstAnswers.TryAdd(key, now.ToUnixTimeSeconds());
    }

    /// Not enabled after all: the next answer counts as the first again.
    public void Refused(string account, string model)
    {
        if (Key(account, model) is { } key) firstAnswers.Remove(key);
    }

    public bool MayStillBeRefused(string account, string model, DateTimeOffset now)
    {
        if (Key(account, model) is not { } key || !firstAnswers.TryGetValue(key, out var first)) return false;
        // A clock set back must not keep the note up for longer.
        var since = now.ToUnixTimeSeconds() - first;
        return since >= 0 && since < Settling.TotalSeconds;
    }
}
