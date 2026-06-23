namespace SerbianRussianAnki.Setup.Cli;

internal interface CommandDefinition
{
    string Name { get; }

    string Summary { get; }

    ValueTask<int> RunAsync(CommandContext context, IReadOnlyList<string> args, CancellationToken cancellationToken);

    void WriteHelp(TextWriter writer);
}
