using SerbianRussianAnki.Setup.Cli;

namespace SerbianRussianAnki.Setup.Infrastructure;

internal sealed record BoundedParallelism(int Degree)
{
    public static int MaxDegree => Math.Max(1, Environment.ProcessorCount);

    public static BoundedParallelism Create(int? requestedDegree)
    {
        var degree = requestedDegree ?? MaxDegree;
        if (degree < 1)
        {
            throw new CliException("--parallelism must be at least 1.");
        }

        if (degree > MaxDegree)
        {
            throw new CliException($"--parallelism must be <= available CPU cores ({MaxDegree}).");
        }

        return new BoundedParallelism(degree);
    }
}
