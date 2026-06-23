using SerbianRussianAnki.Setup.Cli;
using SerbianRussianAnki.Setup.Infrastructure;

namespace SerbianRussianAnki.Setup.Commands;

internal sealed class SelfCheckCommand : CommandDefinition
{
    public string Name => "self-check";

    public string Summary => "Validate setup shell infrastructure without touching setup outputs.";

    public async ValueTask<int> RunAsync(
        CommandContext context,
        IReadOnlyList<string> args,
        CancellationToken cancellationToken)
    {
        var reader = new ArgumentReader(args);
        reader.EnsureNoRemaining();

        context.Progress.Section("setup shell self-check");
        context.Progress.Info($"repo_root={context.RepoRoot.FullName}");
        context.Progress.Info($"parallelism={context.Parallelism.Degree}");

        var setupContract = context.Paths.Resolve("docs/setup-contract.md");
        if (!File.Exists(setupContract))
        {
            context.Error.WriteLine($"Missing setup contract: {context.Paths.Relative(setupContract)}");
            return 1;
        }

        await VerifyDeterministicParallelism(context.Parallelism, cancellationToken);
        await VerifyJsonlRoundTrip(cancellationToken);

        context.Progress.Info("self_check=ok");
        return 0;
    }

    public void WriteHelp(TextWriter writer)
    {
        writer.WriteLine("Usage: self-check");
        writer.WriteLine();
        writer.WriteLine("Validates command dispatch, path resolution, deterministic parallel helper behavior, and JSONL helpers.");
        writer.WriteLine("This command writes only to a temporary file and does not modify repository setup outputs.");
    }

    private static async Task VerifyDeterministicParallelism(
        BoundedParallelism parallelism,
        CancellationToken cancellationToken)
    {
        var inputs = Enumerable.Range(1, 8).ToArray();
        var outputs = await ParallelWork.SelectInInputOrderAsync(
            inputs,
            parallelism,
            async (value, token) =>
            {
                await Task.Delay(8 - value, token);
                return value * value;
            },
            cancellationToken);

        var expected = inputs.Select(value => value * value);
        if (!outputs.SequenceEqual(expected))
        {
            throw new CliException("Deterministic parallel helper returned results out of input order.");
        }
    }

    private static async Task VerifyJsonlRoundTrip(CancellationToken cancellationToken)
    {
        var tempFile = Path.GetTempFileName();
        const string SerbianSample = "ku\u0107a";
        const string RussianSample = "\u0434\u043e\u043c";

        try
        {
            await using (var stream = File.Create(tempFile))
            await using (var writer = new StreamWriter(stream))
            {
                await Jsonl.WriteLineAsync(writer, new { key = SerbianSample, value = 1 }, cancellationToken);
                await Jsonl.WriteLineAsync(writer, new { key = RussianSample, value = 2 }, cancellationToken);
            }

            var rows = new List<string>();
            await foreach (var row in Jsonl.ReadLinesAsync(tempFile, cancellationToken))
            {
                rows.Add(row);
            }

            if (rows.Count != 2 ||
                !rows[0].Contains(SerbianSample, StringComparison.Ordinal) ||
                !rows[1].Contains(RussianSample, StringComparison.Ordinal))
            {
                throw new CliException("JSONL helper failed to preserve UTF-8 row content.");
            }
        }
        finally
        {
            File.Delete(tempFile);
        }
    }
}
