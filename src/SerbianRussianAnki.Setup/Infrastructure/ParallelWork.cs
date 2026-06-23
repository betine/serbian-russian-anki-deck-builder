namespace SerbianRussianAnki.Setup.Infrastructure;

internal static class ParallelWork
{
    public static async Task<IReadOnlyList<TResult>> SelectInInputOrderAsync<TInput, TResult>(
        IReadOnlyList<TInput> inputs,
        BoundedParallelism parallelism,
        Func<TInput, CancellationToken, ValueTask<TResult>> selector,
        CancellationToken cancellationToken)
    {
        var results = new TResult[inputs.Count];

        await Parallel.ForEachAsync(
            Enumerable.Range(0, inputs.Count),
            new ParallelOptions
            {
                MaxDegreeOfParallelism = parallelism.Degree,
                CancellationToken = cancellationToken,
            },
            async (index, token) =>
            {
                results[index] = await selector(inputs[index], token);
            });

        return results;
    }
}
