namespace SerbianRussianAnki.Setup.Cli;

internal sealed class SetupCli(IReadOnlyList<CommandDefinition> commands)
{
    private readonly IReadOnlyDictionary<string, CommandDefinition> _commands =
        commands.ToDictionary(command => command.Name, StringComparer.Ordinal);

    public static SetupCli Create(IReadOnlyList<CommandDefinition> commands) => new(commands);

    public async ValueTask<int> RunAsync(IReadOnlyList<string> args, CancellationToken cancellationToken)
    {
        try
        {
            var options = GlobalOptions.Parse(args);

            if (options.ShowRootHelp || options.CommandName is null)
            {
                WriteRootHelp(Console.Out);
                return 0;
            }

            if (options.CommandName == "help")
            {
                WriteCommandHelp(options.CommandArgs);
                return 0;
            }

            if (!_commands.TryGetValue(options.CommandName, out var command))
            {
                Console.Error.WriteLine($"Unknown command: {options.CommandName}");
                Console.Error.WriteLine("Run with --help to list available commands.");
                return 2;
            }

            if (options.CommandArgs is ["--help"] or ["-h"])
            {
                command.WriteHelp(Console.Out);
                return 0;
            }

            var context = new CommandContext(options.RepoRoot, options.Parallelism, Console.Out, Console.Error);
            return await command.RunAsync(context, options.CommandArgs, cancellationToken);
        }
        catch (CliException error)
        {
            Console.Error.WriteLine(error.Message);
            return 2;
        }
    }

    private void WriteRootHelp(TextWriter writer)
    {
        writer.WriteLine("Serbian-Russian Anki setup shell");
        writer.WriteLine();
        writer.WriteLine("Usage:");
        writer.WriteLine("  dotnet run --project src/SerbianRussianAnki.Setup -- [global-options] <command> [command-options]");
        writer.WriteLine();
        writer.WriteLine("Global options:");
        writer.WriteLine("  --repo-root <dir>       Repository root. Default: current directory.");
        writer.WriteLine($"  --parallelism <n>       Worker count for safe parallel processing. Default: {Environment.ProcessorCount}; bounds: 1..{Environment.ProcessorCount}.");
        writer.WriteLine("  --help, -h              Show this help.");
        writer.WriteLine();
        writer.WriteLine("Commands:");

        foreach (var command in _commands.Values.OrderBy(command => command.Name, StringComparer.Ordinal))
        {
            writer.WriteLine($"  {command.Name.PadRight(34)} {command.Summary}");
        }
    }

    private void WriteCommandHelp(IReadOnlyList<string> args)
    {
        if (args.Count == 0)
        {
            WriteRootHelp(Console.Out);
            return;
        }

        if (args.Count > 1)
        {
            throw new CliException("help accepts at most one command name.");
        }

        if (!_commands.TryGetValue(args[0], out var command))
        {
            throw new CliException($"Unknown command: {args[0]}");
        }

        command.WriteHelp(Console.Out);
    }
}
