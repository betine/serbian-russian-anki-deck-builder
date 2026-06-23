using SerbianRussianAnki.Setup.Cli;

namespace SerbianRussianAnki.Setup.Commands;

internal static class CommandCatalog
{
    public static IReadOnlyList<CommandDefinition> Create()
    {
        return
        [
            new SelfCheckCommand(),
            new ReservedSetupCommand("bootstrap", "Reserved bootstrap downloader and orchestrator command.", "STEP-003"),
            new ReservedSetupCommand("extract-srwiktionary-pages", "Reserved Serbian Wiktionary page extraction command.", "STEP-004"),
            new ReservedSetupCommand("extract-srwiktionary-lemmas", "Reserved Serbian Wiktionary lemma extraction command.", "STEP-004"),
            new ReservedSetupCommand("merge-srwiktionary-lemmas", "Reserved Serbian Wiktionary lemma merge command.", "STEP-004"),
            new ReservedSetupCommand("prepare-leipzig-corpus-index", "Reserved Leipzig corpus index command.", "STEP-005"),
            new ReservedSetupCommand("link-corpus-forms-to-lemmas", "Reserved corpus form to lemma linking command.", "STEP-005"),
            new ReservedSetupCommand("prepare-panlex-sr-ru-lexicon", "Reserved Serbian-Russian lexicon command.", "STEP-006"),
            new ReservedSetupCommand("prepare-russian-lexicon", "Reserved Russian lexicon command.", "STEP-006"),
            new ReservedSetupCommand("prepare-grammar-index", "Reserved grammar index command.", "STEP-007"),
            new ReservedSetupCommand("prepare-noun-animacy-index", "Reserved noun animacy index command.", "STEP-007"),
            new ReservedSetupCommand("prepare-noun-paradigm-index", "Reserved noun paradigm index command.", "STEP-007"),
            new ReservedSetupCommand("audit-noun-paradigms", "Reserved noun paradigm audit command.", "STEP-007"),
            new ReservedSetupCommand("build-dangerous-word-candidates", "Reserved dangerous-word candidate command.", "STEP-008"),
            new ReservedSetupCommand("prepare-dangerous-word-review", "Reserved dangerous-word review preparation command.", "STEP-008"),
            new ReservedSetupCommand("apply-dangerous-word-review", "Reserved dangerous-word review application command.", "STEP-008"),
        ];
    }
}
