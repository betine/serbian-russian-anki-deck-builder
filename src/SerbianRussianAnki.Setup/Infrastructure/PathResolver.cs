namespace SerbianRussianAnki.Setup.Infrastructure;

internal sealed class PathResolver(DirectoryInfo repoRoot)
{
    public string Resolve(string path)
    {
        return Path.IsPathFullyQualified(path)
            ? Path.GetFullPath(path)
            : Path.GetFullPath(Path.Combine(repoRoot.FullName, path));
    }

    public string Relative(string path)
    {
        return Path.GetRelativePath(repoRoot.FullName, Path.GetFullPath(path));
    }
}
