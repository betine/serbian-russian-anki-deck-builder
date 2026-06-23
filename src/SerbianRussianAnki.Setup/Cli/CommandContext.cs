using SerbianRussianAnki.Setup.Infrastructure;

namespace SerbianRussianAnki.Setup.Cli;

internal sealed class CommandContext(
    DirectoryInfo repoRoot,
    BoundedParallelism parallelism,
    TextWriter output,
    TextWriter error)
{
    public DirectoryInfo RepoRoot { get; } = repoRoot;

    public BoundedParallelism Parallelism { get; } = parallelism;

    public TextWriter Output { get; } = output;

    public TextWriter Error { get; } = error;

    public PathResolver Paths { get; } = new(repoRoot);

    public ProgressReporter Progress { get; } = new(output);
}
