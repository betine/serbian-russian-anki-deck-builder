using SerbianRussianAnki.Setup.Cli;
using SerbianRussianAnki.Setup.Commands;

return await SetupCli.Create(CommandCatalog.Create()).RunAsync(args, CancellationToken.None);
