import { existsSync, readdirSync, statSync } from "node:fs";
import { rm } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";

type Options = {
  yes: boolean;
  dryRun: boolean;
  includeNodeModules: boolean;
};

type Target = {
  path: string;
  reason: string;
};

const ROOT = process.cwd();

const LOCAL_STATE_TARGETS: Target[] = [
  { path: "raw/_downloads", reason: "download cache" },
  { path: "raw/corpus", reason: "downloaded Leipzig/Wikimedia raw data" },
  { path: "raw/dictionaries/frequencywords", reason: "downloaded third-party raw data" },
  { path: "raw/dictionaries/opencorpora", reason: "optional downloaded third-party raw data" },
  { path: "raw/dictionaries/panlex", reason: "downloaded third-party raw data" },
  { path: "raw/dictionaries/ruwiktionary", reason: "downloaded third-party raw data" },

  { path: "data/bootstrap-report.json", reason: "setup report" },
  { path: "data/caches", reason: "runtime caches" },
  { path: "data/corpus-index", reason: "generated corpus indexes" },
  { path: "data/lemma-index", reason: "generated lemma indexes" },
  { path: "data/wiktionary-sr", reason: "generated Wiktionary indexes" },

  { path: "data/dictionaries/review", reason: "generated dangerous-word review queue" },
  { path: "data/dictionaries/dangerous-word-candidates.jsonl", reason: "generated dangerous-word candidates" },
  { path: "data/dictionaries/dangerous-word-candidates-report.json", reason: "generated dangerous-word report" },
  { path: "data/dictionaries/ru-form-to-lemma.jsonl", reason: "generated Russian lexicon" },
  { path: "data/dictionaries/ru-lemmas.jsonl", reason: "generated Russian lexicon" },
  { path: "data/dictionaries/ru-lexicon-report.json", reason: "generated Russian lexicon report" },
  { path: "data/dictionaries/sr-ru-lexicon.harvested.jsonl", reason: "generated low-trust harvested lexicon" },
  { path: "data/dictionaries/sr-ru-lexicon.jsonl", reason: "generated Serbian-Russian lexicon" },
  { path: "data/dictionaries/sr-ru-lexicon-report.json", reason: "generated Serbian-Russian lexicon report" },

  { path: "data/grammar-index/audit", reason: "generated grammar audit" },
  { path: "data/grammar-index/grammar-forms.jsonl", reason: "generated grammar index" },
  { path: "data/grammar-index/grammar-forms-report.json", reason: "generated grammar report" },
  { path: "data/grammar-index/noun-animacy.jsonl", reason: "generated noun animacy index" },
  { path: "data/grammar-index/noun-animacy-report.json", reason: "generated noun animacy report" },
  { path: "data/grammar-index/noun-paradigms.jsonl", reason: "generated noun paradigm index" },
  { path: "data/grammar-index/noun-paradigms-report.json", reason: "generated noun paradigm report" },

  { path: "runs", reason: "local generation runs" },
  { path: "tmp", reason: "temporary local files" },
  { path: "backups", reason: "local backups" },
];

const NODE_MODULES_TARGET: Target = {
  path: "node_modules",
  reason: "installed npm dependencies",
};

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const targets = options.includeNodeModules ? [...LOCAL_STATE_TARGETS, NODE_MODULES_TARGET] : LOCAL_STATE_TARGETS;
  const existing = targets.filter((target) => existsSync(target.path));

  section("Serbian Ankii Generator local cleanup");
  console.log("This removes downloaded raw data, generated indexes, local runs, and temporary files.");
  console.log("Project source files and *.manual.jsonl files are preserved.");

  if (options.includeNodeModules) {
    console.log("node_modules will also be removed.");
  } else {
    console.log("node_modules is preserved. Use --include-node-modules for a full clean-clone reset.");
  }

  section(options.dryRun ? "dry run" : "planned removals");
  if (existing.length === 0) {
    console.log("Nothing to remove.");
    return;
  }

  let totalBytes = 0;
  for (const target of existing) {
    const bytes = sizeOf(target.path);
    totalBytes += bytes;
    console.log(`${formatBytes(bytes).padStart(10)}  ${target.path}  # ${target.reason}`);
  }
  console.log(`${"-".repeat(10)}  ${existing.length} paths, ${formatBytes(totalBytes)} total`);

  if (options.dryRun) {
    console.log("");
    console.log("No files were removed. Run with --yes to remove them.");
    return;
  }

  if (!options.yes) {
    await confirmInteractive();
  }

  section("removing");
  for (const target of existing) {
    await safeRemove(target.path);
    console.log(`[removed] ${target.path}`);
  }

  section("done");
  console.log("Local generated state removed.");
  if (options.includeNodeModules) {
    console.log("Run `npm install` or `npm run setup` to reinstall dependencies.");
  } else {
    console.log("Run `npm run setup` to download raw data and rebuild indexes again.");
  }
}

function parseArgs(args: string[]): Options {
  const options: Options = {
    yes: false,
    dryRun: false,
    includeNodeModules: false,
  };

  for (const arg of args) {
    if (arg === "--help" || arg === "-h") {
      printHelp();
      process.exit(0);
    } else if (arg === "--yes" || arg === "-y") {
      options.yes = true;
    } else if (arg === "--dry-run") {
      options.dryRun = true;
    } else if (arg === "--include-node-modules") {
      options.includeNodeModules = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return options;
}

async function safeRemove(relativePath: string): Promise<void> {
  const absolute = resolve(ROOT, relativePath);
  const rootWithSep = ROOT.endsWith(sep) ? ROOT : `${ROOT}${sep}`;
  if (absolute !== ROOT && !absolute.startsWith(rootWithSep)) {
    throw new Error(`Refusing to remove outside repository: ${absolute}`);
  }
  if (absolute === ROOT) {
    throw new Error("Refusing to remove repository root.");
  }
  await rm(absolute, { recursive: true, force: true });
}

function sizeOf(path: string): number {
  if (!existsSync(path)) {
    return 0;
  }
  const stat = statSync(path);
  if (stat.isFile()) {
    return stat.size;
  }
  if (!stat.isDirectory()) {
    return 0;
  }

  let total = 0;
  const stack = [path];
  while (stack.length > 0) {
    const current = stack.pop() as string;
    const entries = statSync(current).isDirectory() ? readDirSafe(current) : [];
    for (const entry of entries) {
      const entryStat = statSync(entry);
      if (entryStat.isDirectory()) {
        stack.push(entry);
      } else if (entryStat.isFile()) {
        total += entryStat.size;
      }
    }
  }
  return total;
}

function readDirSafe(path: string): string[] {
  return readdirSync(path).map((name: string) => `${path}${sep}${name}`);
}

async function confirmInteractive(): Promise<void> {
  const rl = createInterface({ input, output });
  const answer = await rl.question("Remove local generated state? Type 'yes': ");
  rl.close();
  if (answer.trim().toLowerCase() !== "yes") {
    throw new Error("Cleanup cancelled.");
  }
}

function formatBytes(bytes: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
}

function section(title: string): void {
  console.log("");
  console.log(`== ${title} ==`);
}

function printHelp(): void {
  console.log(`Usage:
  npm run clean:local:dry-run
  npm run clean:local
  npm run reset:local
  node scripts/clean-local-state.ts [options]

Options:
  --dry-run                 Show what would be removed.
  --yes, -y                 Do not ask for confirmation.
  --include-node-modules    Also remove node_modules.
`);
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error("");
  console.error(`cleanup failed: ${message}`);
  process.exit(1);
});
