namespace SerbianRussianAnki.Setup.Infrastructure;

internal sealed class ProgressReporter(TextWriter writer)
{
    public void Section(string title)
    {
        writer.WriteLine();
        writer.WriteLine($"== {title} ==");
    }

    public void Info(string message)
    {
        writer.WriteLine(message);
    }

    public void Step(string status, string message)
    {
        writer.WriteLine($"[{status}] {message}");
    }
}
