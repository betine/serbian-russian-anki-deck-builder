using System.Text.Encodings.Web;
using System.Text.Json;

namespace SerbianRussianAnki.Setup.Infrastructure;

internal static class DeterministicJson
{
    public static JsonSerializerOptions JsonlOptions { get; } = new()
    {
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
        WriteIndented = false,
    };

    public static JsonSerializerOptions ReportOptions { get; } = new()
    {
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
        WriteIndented = true,
    };
}
