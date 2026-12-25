using System.Globalization;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.Unicode;

namespace EgressView.Agent.Core;

/// Traffic amounts in words, the same for every screen and for what the AI is
/// given: the same amount written two ways reads as two amounts.
public static class ByteText
{
    public static string Of(long bytes) => bytes < 1024 ? $"{bytes} B" : bytes < 1_048_576 ? $"{bytes / 1024d:N1} KiB"
        : bytes < 1_073_741_824 ? $"{bytes / 1_048_576d:N1} MiB" : $"{bytes / 1_073_741_824d:N1} GiB";

    public static string Of(ulong bytes) => Of((long)Math.Min(bytes, long.MaxValue));
}

/// An amount is sent the way the screens write it, with the exact number
/// after it to calculate with. Given only the number, a model writes "7.9 GB"
/// next to a card that says 7.4 GiB.
internal sealed class ShownBytesConverter : JsonConverter<ulong>
{
    public override ulong Read(ref Utf8JsonReader reader, Type type, JsonSerializerOptions options) => throw new NotSupportedException();
    public override void Write(Utf8JsonWriter writer, ulong value, JsonSerializerOptions options) =>
        writer.WriteStringValue(string.Create(CultureInfo.InvariantCulture, $"{ByteText.Of(value)} ({value} bytes)"));
}

internal sealed class ShownSignedBytesConverter : JsonConverter<long>
{
    public override long Read(ref Utf8JsonReader reader, Type type, JsonSerializerOptions options) => throw new NotSupportedException();
    public override void Write(Utf8JsonWriter writer, long value, JsonSerializerOptions options) =>
        writer.WriteStringValue(string.Create(CultureInfo.InvariantCulture, $"{ByteText.Of(value)} ({value} bytes)"));
}

/// Times in this PC's own time, as on its screens. In UTC a model repeats the
/// UTC hour, which is another hour of the day to the reader.
internal sealed class LocalTimeConverter(TimeZoneInfo zone) : JsonConverter<DateTimeOffset>
{
    public override DateTimeOffset Read(ref Utf8JsonReader reader, Type type, JsonSerializerOptions options) => reader.GetDateTimeOffset();
    // Raw, or the plus sign of the offset is written as \u002B.
    public override void Write(Utf8JsonWriter writer, DateTimeOffset value, JsonSerializerOptions options) => writer.WriteRawValue(
        "\"" + TimeZoneInfo.ConvertTime(value, zone).ToString("yyyy-MM-dd'T'HH:mm:sszzz", CultureInfo.InvariantCulture) + "\"");
}

internal static class AiContextJson
{
    internal static JsonSerializerOptions Options(TimeZoneInfo zone) => new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        WriteIndented = true,
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
        // Names and notes as they are read. This encoder still escapes < and
        // >, so no name can close the tag the context is sent in.
        Encoder = JavaScriptEncoder.Create(UnicodeRanges.All),
        Converters = { new LocalTimeConverter(zone) },
    };
}
