namespace SerbianRussianAnki.Setup.Cli;

internal sealed class ArgumentReader(IReadOnlyList<string> args)
{
    private readonly List<string> _remaining = [.. args];

    public bool TryReadFlag(string longName, string? shortName = null)
    {
        var index = _remaining.FindIndex(value => value == longName || (shortName is not null && value == shortName));
        if (index < 0)
        {
            return false;
        }

        _remaining.RemoveAt(index);
        return true;
    }

    public string? TryReadValue(string longName)
    {
        var index = _remaining.FindIndex(value => value == longName);
        if (index < 0)
        {
            return null;
        }

        if (index + 1 >= _remaining.Count)
        {
            throw new CliException($"{longName} requires a value.");
        }

        var value = _remaining[index + 1];
        _remaining.RemoveRange(index, 2);
        return value;
    }

    public IReadOnlyList<string> Remaining => _remaining;

    public void EnsureNoRemaining()
    {
        if (_remaining.Count > 0)
        {
            throw new CliException($"Unknown argument: {_remaining[0]}");
        }
    }
}
