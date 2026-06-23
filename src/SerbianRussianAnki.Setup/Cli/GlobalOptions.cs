using SerbianRussianAnki.Setup.Infrastructure;

namespace SerbianRussianAnki.Setup.Cli;

internal sealed record GlobalOptions(
    DirectoryInfo RepoRoot,
    BoundedParallelism Parallelism,
    string? CommandName,
    IReadOnlyList<string> CommandArgs,
    bool ShowRootHelp)
{
    public static GlobalOptions Parse(IReadOnlyList<string> args)
    {
        var repoRoot = new DirectoryInfo(Directory.GetCurrentDirectory());
        int? requestedParallelism = null;
        string? commandName = null;
        var commandArgs = new List<string>();
        var showRootHelp = false;

        for (var index = 0; index < args.Count; index += 1)
        {
            var arg = args[index];

            if (arg == "--")
            {
                if (index + 1 < args.Count)
                {
                    commandName ??= args[index + 1];
                    commandArgs.AddRange(args.Skip(index + 2));
                }

                break;
            }

            if (commandName is not null)
            {
                commandArgs.Add(arg);
                continue;
            }

            if (arg is "--help" or "-h")
            {
                showRootHelp = true;
            }
            else if (arg == "--repo-root")
            {
                var value = RequireNext(args, ref index, arg);
                repoRoot = new DirectoryInfo(Path.GetFullPath(value));
            }
            else if (arg == "--parallelism")
            {
                var value = RequireNext(args, ref index, arg);
                if (!int.TryParse(value, out var parsed))
                {
                    throw new CliException($"{arg} must be an integer.");
                }

                requestedParallelism = parsed;
            }
            else if (arg.StartsWith('-'))
            {
                throw new CliException($"Unknown global argument: {arg}");
            }
            else
            {
                commandName = arg;
            }
        }

        return new GlobalOptions(
            repoRoot,
            BoundedParallelism.Create(requestedParallelism),
            commandName,
            commandArgs,
            showRootHelp);
    }

    private static string RequireNext(IReadOnlyList<string> args, ref int index, string optionName)
    {
        if (index + 1 >= args.Count)
        {
            throw new CliException($"{optionName} requires a value.");
        }

        index += 1;
        return args[index];
    }
}
