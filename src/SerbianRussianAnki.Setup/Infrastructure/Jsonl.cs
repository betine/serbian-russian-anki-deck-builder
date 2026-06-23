using System.Runtime.CompilerServices;
using System.Text.Json;

namespace SerbianRussianAnki.Setup.Infrastructure;

internal static class Jsonl
{
    public static async IAsyncEnumerable<string> ReadLinesAsync(
        string file,
        [EnumeratorCancellation] CancellationToken cancellationToken)
    {
        using var stream = File.OpenRead(file);
        using var reader = new StreamReader(stream);

        while (await reader.ReadLineAsync(cancellationToken) is { } line)
        {
            if (line.Length > 0)
            {
                yield return line;
            }
        }
    }

    public static async ValueTask WriteLineAsync<T>(
        TextWriter writer,
        T value,
        CancellationToken cancellationToken)
    {
        var json = JsonSerializer.Serialize(value, DeterministicJson.JsonlOptions);
        await writer.WriteLineAsync(json.AsMemory(), cancellationToken);
    }
}
