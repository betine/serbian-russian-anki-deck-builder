using SerbianRussianAnki.Setup.Cli;

namespace SerbianRussianAnki.Setup.Commands;

internal sealed class ReservedSetupCommand(string name, string summary, string implementationStep) : CommandDefinition
{
    public string Name { get; } = name;

    public string Summary { get; } = summary;

    public ValueTask<int> RunAsync(CommandContext context, IReadOnlyList<string> args, CancellationToken cancellationToken)
    {
        var reader = new ArgumentReader(args);
        reader.EnsureNoRemaining();

        context.Error.WriteLine($"{Name} is reserved for {implementationStep} and is not implemented in STEP-002.");
        context.Error.WriteLine("Current npm setup entrypoints still use the TypeScript implementation.");
        return ValueTask.FromResult(2);
    }

    public void WriteHelp(TextWriter writer)
    {
        writer.WriteLine($"Usage: {Name} [options]");
        writer.WriteLine();
        writer.WriteLine(Summary);
        writer.WriteLine();
        writer.WriteLine($"Implementation target: {implementationStep}.");
        writer.WriteLine("This command is intentionally a reserved shell placeholder in STEP-002.");
    }
}
