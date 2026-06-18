import { createReadStream, createWriteStream, existsSync, statSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";

type Options = {
  yes: boolean;
  force: boolean;
  dryRun: boolean;
  skipDownload: boolean;
  skipBuild: boolean;
  downloadOnly: boolean;
  buildOnly: boolean;
  skipAudit: boolean;
  downloadRetries: number;
};

type DownloadKind = "direct" | "tar.gz" | "bz2";

type DownloadItem = {
  id: string;
  url: string;
  kind: DownloadKind;
  archive?: string;
  output?: string;
  targetDir?: string;
  marker?: string;
};

type BuildStep = {
  id: string;
  command: string;
  args: string[];
  outputs: string[];
};

type Report = {
  startedAt: string;
  finishedAt?: string;
  options: Options;
  downloads: Array<{ id: string; status: string; path: string }>;
  buildSteps: Array<{ id: string; status: string; exitCode?: number }>;
};

const require = createRequire(import.meta.url);
const unbzip2Stream = require("unbzip2-stream") as () => NodeJS.ReadWriteStream;

const ROOT = process.cwd();
const DOWNLOAD_DIR = join(ROOT, "raw", "_downloads");
const DEFAULT_DOWNLOAD_RETRIES = 4;
const DOWNLOAD_RETRY_DELAYS_MS = [2000, 5000, 10000];

const DOWNLOADS: DownloadItem[] = [
  leipzig("srp_news_2023_30K"),
  leipzig("srp_news_2022_30K"),
  leipzig("srp_news_2019_30K"),
  leipzig("srp-rs_web_2016_1M"),
  leipzig("srp_wikipedia_2021_1M"),
  {
    id: "srwiktionary_xml",
    url: "https://dumps.wikimedia.org/srwiktionary/20260201/srwiktionary-20260201-pages-articles-multistream.xml.bz2",
    kind: "bz2",
    archive: "raw/_downloads/srwiktionary-20260201-pages-articles-multistream.xml.bz2",
    output: "raw/corpus/srwiktionary-20260201-pages-articles-multistream.xml",
  },
  {
    id: "srwiktionary_index",
    url: "https://dumps.wikimedia.org/srwiktionary/20260201/srwiktionary-20260201-pages-articles-multistream-index.txt.bz2",
    kind: "bz2",
    archive: "raw/_downloads/srwiktionary-20260201-pages-articles-multistream-index.txt.bz2",
    output: "raw/corpus/srwiktionary-20260201-pages-articles-multistream-index.txt",
  },
  {
    id: "ruwiktionary_titles",
    url: "https://dumps.wikimedia.org/ruwiktionary/latest/ruwiktionary-latest-all-titles-in-ns0.gz",
    kind: "direct",
    output: "raw/dictionaries/ruwiktionary/ruwiktionary-latest-all-titles-in-ns0.gz",
  },
  {
    id: "frequencywords_ru_50k",
    url: "https://raw.githubusercontent.com/hermitdave/FrequencyWords/master/content/2016/ru/ru_50k.txt",
    kind: "direct",
    output: "raw/dictionaries/frequencywords/ru_50k.txt",
  },
  {
    id: "panlex_readme",
    url: "https://huggingface.co/datasets/cointegrated/panlex-meanings/resolve/main/README.md",
    kind: "direct",
    output: "raw/dictionaries/panlex/README.md",
  },
  {
    id: "panlex_srp",
    url: "https://huggingface.co/datasets/cointegrated/panlex-meanings/resolve/main/data/srp.tsv",
    kind: "direct",
    output: "raw/dictionaries/panlex/data/srp.tsv",
  },
  {
    id: "panlex_rus",
    url: "https://huggingface.co/datasets/cointegrated/panlex-meanings/resolve/main/data/rus.tsv",
    kind: "direct",
    output: "raw/dictionaries/panlex/data/rus.tsv",
  },
];

const BUILD_STEPS: BuildStep[] = [
  nodeStep(
    "extract_srwiktionary_pages",
    "scripts/setup/extract-srwiktionary-pages.ts",
    [
      "--input",
      "raw/corpus/srwiktionary-20260201-pages-articles-multistream.xml",
      "--out-dir",
      "data/wiktionary-sr",
      "--progress-every",
      "10000",
    ],
    ["data/wiktionary-sr/pages.jsonl"],
  ),
  nodeStep("extract_srwiktionary_lemmas", "scripts/setup/extract-srwiktionary-lemmas.ts", [], [
    "data/wiktionary-sr/lemmas.jsonl",
  ]),
  nodeStep("merge_srwiktionary_lemmas", "scripts/setup/merge-srwiktionary-lemmas.ts", [], [
    "data/wiktionary-sr/lemmas.merged.jsonl",
  ]),
  nodeStep(
    "prepare_leipzig_corpus",
    "scripts/setup/prepare-leipzig-corpus-index.ts",
    [
      "--input-dir",
      "raw/corpus",
      "--out-dir",
      "data/corpus-index",
      "--max-example-forms",
      "250000",
      "--progress-every",
      "250000",
    ],
    ["data/corpus-index/forms-frequency.jsonl", "data/corpus-index/examples-by-form.jsonl"],
  ),
  nodeStep("link_corpus_lemmas", "scripts/setup/link-corpus-forms-to-lemmas.ts", [], [
    "data/lemma-index/lemma-frequency.jsonl",
    "data/lemma-index/form-to-lemma.jsonl",
  ]),
  nodeStep("prepare_sr_ru_lexicon", "scripts/setup/prepare-panlex-sr-ru-lexicon.ts", [], [
    "data/dictionaries/sr-ru-lexicon.jsonl",
  ]),
  nodeStep("prepare_russian_lexicon", "scripts/setup/prepare-russian-lexicon.ts", [], [
    "data/dictionaries/ru-lemmas.jsonl",
  ]),
  nodeStep("prepare_grammar_index", "scripts/setup/prepare-grammar-index.ts", [], [
    "data/grammar-index/grammar-forms.jsonl",
  ]),
  nodeStep("prepare_noun_animacy", "scripts/setup/prepare-noun-animacy-index.ts", [], [
    "data/grammar-index/noun-animacy.jsonl",
  ]),
  nodeStep("prepare_noun_paradigms", "scripts/setup/prepare-noun-paradigm-index.ts", [], [
    "data/grammar-index/noun-paradigms.jsonl",
  ]),
  nodeStep("build_dangerous_candidates", "scripts/setup/build-dangerous-word-candidates.ts", [], [
    "data/dictionaries/dangerous-word-candidates.jsonl",
  ]),
  nodeStep("prepare_dangerous_review", "scripts/setup/prepare-dangerous-word-review.ts", [], [
    "data/dictionaries/review/dangerous-word-review.todo.jsonl",
  ]),
  nodeStep("audit_noun_paradigms", "scripts/setup/audit-noun-paradigms.ts", [], [
    "data/grammar-index/audit/noun-paradigms-audit-report.json",
  ]),
];

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  if (options.downloadOnly) {
    options.skipBuild = true;
  }
  if (options.buildOnly) {
    options.skipDownload = true;
  }

  const report: Report = {
    startedAt: new Date().toISOString(),
    options,
    downloads: [],
    buildSteps: [],
  };

  printHeader();
  printLicenseNotice();

  if (!options.yes && !options.dryRun) {
    await confirmInteractive();
  }

  if (options.dryRun) {
    printDryRun();
    return;
  }

  await ensureBaseDirs();

  if (!options.skipDownload) {
    await runDownloads(options, report);
  } else {
    section("downloads skipped");
  }

  if (!options.skipBuild) {
    await runBuild(options, report);
  } else {
    section("build skipped");
  }

  report.finishedAt = new Date().toISOString();
  await mkdir("data", { recursive: true });
  await writeFile("data/bootstrap-report.json", `${JSON.stringify(report, null, 2)}\n`, "utf8");

  section("done");
  console.log("Data bootstrap complete.");
  console.log("Report: data/bootstrap-report.json");
}

function leipzig(id: string): DownloadItem {
  return {
    id,
    url: `https://downloads.wortschatz-leipzig.de/corpora/${id}.tar.gz`,
    kind: "tar.gz",
    archive: `raw/_downloads/${id}.tar.gz`,
    targetDir: `raw/corpus/${id}`,
    marker: `raw/corpus/${id}/${id}-words.txt`,
  };
}

function nodeStep(id: string, script: string, args: string[] = [], outputs: string[] = []): BuildStep {
  return {
    id,
    command: nodeBin(),
    args: [script, ...args],
    outputs,
  };
}

async function runDownloads(options: Options, report: Report): Promise<void> {
  section("download raw sources");
  let index = 0;
  for (const item of DOWNLOADS) {
    index += 1;
    const label = `${index}/${DOWNLOADS.length} ${item.id}`;
    const targetPath = resolveOutputPath(item);
    if (!options.force && existsSync(targetPath)) {
      console.log(`[skip] ${label} -> ${relative(targetPath)}`);
      report.downloads.push({ id: item.id, status: "skipped_existing_output", path: relative(targetPath) });
      continue;
    }

    const downloadPath = item.archive ?? item.output;
    if (!downloadPath) {
      throw new Error(`Download item has no output path: ${item.id}`);
    }

    await downloadFile(item.url, downloadPath, label, options.force, options.downloadRetries);

    if (item.kind === "tar.gz") {
      await extractTarGz(item, options.force);
    } else if (item.kind === "bz2") {
      await decompressBz2(item, options.force);
    }

    report.downloads.push({ id: item.id, status: "ready", path: relative(targetPath) });
  }
}

async function runBuild(options: Options, report: Report): Promise<void> {
  section("build data indexes");
  const steps = options.skipAudit ? BUILD_STEPS.filter((step) => step.id !== "audit_noun_paradigms") : BUILD_STEPS;
  let index = 0;
  for (const step of steps) {
    index += 1;
    const label = `${index}/${steps.length} ${step.id}`;
    if (!options.force && step.outputs.length > 0 && step.outputs.every((path) => existsSync(path))) {
      console.log(`[skip] ${label} -> ${step.outputs.join(", ")}`);
      report.buildSteps.push({ id: step.id, status: "skipped_existing_output" });
      continue;
    }
    const result = await runProcess(label, step.command, step.args);
    report.buildSteps.push({ id: step.id, status: result === 0 ? "ok" : "failed", exitCode: result });
    if (result !== 0) {
      throw new Error(`Build step failed: ${step.id} (exit ${result})`);
    }
  }
}

async function downloadFile(
  url: string,
  path: string,
  label: string,
  force: boolean,
  maxAttempts: number,
): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  if (!force && existsSync(path)) {
    console.log(`[skip] ${label} archive exists -> ${relative(path)}`);
    return;
  }

  const partPath = `${path}.part`;
  const attempts = Math.max(1, maxAttempts);
  let lastError: unknown = null;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    await rm(partPath, { force: true });

    console.log(`[get ] ${label}${attempts > 1 ? ` attempt ${attempt}/${attempts}` : ""}`);
    console.log(`      ${url}`);

    try {
      await downloadFileOnce(url, path, partPath, label);
      return;
    } catch (error) {
      lastError = error;
      await rm(partPath, { force: true });
      if (attempt >= attempts) {
        break;
      }
      const delayMs = retryDelayMs(attempt);
      console.log(`      download failed: ${formatError(error)}; retrying in ${Math.round(delayMs / 1000)}s`);
      await sleep(delayMs);
    }
  }

  throw new Error(`Download failed after ${attempts} attempt(s): ${url}; last error: ${formatError(lastError)}`);
}

async function downloadFileOnce(url: string, path: string, partPath: string, label: string): Promise<void> {
  const response = await fetch(url, { redirect: "follow" });
  if (!response.ok || !response.body) {
    throw new Error(`HTTP ${response.status} ${response.statusText}`);
  }

  const total = Number(response.headers.get("content-length") ?? "0");
  const started = Date.now();
  let written = 0;
  let lastRender = 0;

  const progress = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      written += chunk.length;
      const now = Date.now();
      if (now - lastRender > 250) {
        renderProgress(label, written, total, started);
        lastRender = now;
      }
      callback(null, chunk);
    },
  });

  await pipeline(response.body, progress, createWriteStream(partPath));
  renderProgress(label, written, total, started);
  process.stdout.write("\n");
  await rm(path, { force: true });
  await import("node:fs/promises").then((fs) => fs.rename(partPath, path));
}

async function extractTarGz(item: DownloadItem, force: boolean): Promise<void> {
  if (!item.archive || !item.targetDir) {
    throw new Error(`Invalid tar.gz item: ${item.id}`);
  }
  if (!force && item.marker && existsSync(item.marker)) {
    console.log(`[skip] extract ${item.id} -> ${item.targetDir}`);
    return;
  }

  await mkdir("raw/corpus", { recursive: true });
  console.log(`[x   ] extract ${item.id}`);
  const code = await runProcess(`tar ${item.id}`, tarBin(), ["-xzf", item.archive, "-C", "raw/corpus"], {
    quiet: true,
  });
  if (code !== 0) {
    throw new Error(`tar extraction failed for ${item.archive}. Ensure system 'tar' is available.`);
  }
}

async function decompressBz2(item: DownloadItem, force: boolean): Promise<void> {
  if (!item.archive || !item.output) {
    throw new Error(`Invalid bz2 item: ${item.id}`);
  }
  if (!force && existsSync(item.output)) {
    console.log(`[skip] decompress ${item.id} -> ${relative(item.output)}`);
    return;
  }

  await mkdir(dirname(item.output), { recursive: true });
  const sourceSize = statSync(item.archive).size;
  let read = 0;
  const started = Date.now();

  const progress = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      read += chunk.length;
      renderProgress(`decompress ${item.id}`, read, sourceSize, started);
      callback(null, chunk);
    },
  });

  console.log(`[bz2 ] decompress ${item.id}`);
  await pipeline(createReadStream(item.archive), progress, unbzip2Stream(), createWriteStream(`${item.output}.part`));
  process.stdout.write("\n");
  await rm(item.output, { force: true });
  await import("node:fs/promises").then((fs) => fs.rename(`${item.output}.part`, item.output as string));
}

async function runProcess(
  label: string,
  command: string,
  args: string[],
  opts: { quiet?: boolean } = {},
): Promise<number> {
  console.log(`[run ] ${label}`);
  if (!opts.quiet) {
    console.log(`      ${command} ${args.join(" ")}`);
  }

  return await new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: ROOT,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => writeProcessOutput(chunk));
    child.stderr.on("data", (chunk: string) => writeProcessOutput(chunk));
    child.on("error", reject);
    child.on("close", (code) => resolve(code ?? 1));
  });
}

function writeProcessOutput(chunk: string): void {
  for (const line of chunk.split(/\r?\n/)) {
    if (line.trim()) {
      console.log(`      ${line}`);
    }
  }
}

async function ensureBaseDirs(): Promise<void> {
  await mkdir(DOWNLOAD_DIR, { recursive: true });
  await mkdir("raw/corpus", { recursive: true });
  await mkdir("raw/dictionaries/panlex/data", { recursive: true });
  await mkdir("raw/dictionaries/ruwiktionary", { recursive: true });
  await mkdir("raw/dictionaries/frequencywords", { recursive: true });
  await mkdir("data/dictionaries", { recursive: true });
  await mkdir("data/grammar-index", { recursive: true });
}

function resolveOutputPath(item: DownloadItem): string {
  if (item.kind === "tar.gz") {
    if (!item.marker && !item.targetDir) {
      throw new Error(`Missing target for ${item.id}`);
    }
    return item.marker ?? item.targetDir ?? "";
  }
  if (!item.output) {
    throw new Error(`Missing output for ${item.id}`);
  }
  return item.output;
}

function renderProgress(label: string, current: number, total: number, started: number): void {
  const elapsed = Math.max(0.001, (Date.now() - started) / 1000);
  const speed = current / elapsed;
  const prefix = `      ${label}`;
  const clear = "\r\x1b[K";
  if (total > 0 && current <= total * 1.05) {
    const ratio = Math.min(1, current / total);
    const percent = `${Math.floor(ratio * 100)}`.padStart(3, " ");
    process.stdout.write(
      `${clear}${prefix} ${bar(ratio)} ${percent}% ${formatBytes(current)} / ${formatBytes(total)} ${formatBytes(speed)}/s`,
    );
  } else {
    process.stdout.write(`${clear}${prefix} ${formatBytes(current)} ${formatBytes(speed)}/s`);
  }
}

function bar(ratio: number): string {
  const width = 24;
  const filled = Math.round(ratio * width);
  return `[${"#".repeat(filled)}${"-".repeat(width - filled)}]`;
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

function parseArgs(args: string[]): Options {
  const options: Options = {
    yes: false,
    force: false,
    dryRun: false,
    skipDownload: false,
    skipBuild: false,
    downloadOnly: false,
    buildOnly: false,
    skipAudit: false,
    downloadRetries: DEFAULT_DOWNLOAD_RETRIES,
  };

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--help" || arg === "-h") {
      printHelp();
      process.exit(0);
    } else if (arg === "--yes" || arg === "-y") {
      options.yes = true;
    } else if (arg === "--force") {
      options.force = true;
    } else if (arg === "--dry-run") {
      options.dryRun = true;
    } else if (arg === "--skip-download") {
      options.skipDownload = true;
    } else if (arg === "--skip-build") {
      options.skipBuild = true;
    } else if (arg === "--download-only") {
      options.downloadOnly = true;
    } else if (arg === "--build-only") {
      options.buildOnly = true;
    } else if (arg === "--skip-audit") {
      options.skipAudit = true;
    } else if (arg === "--download-retries") {
      options.downloadRetries = parsePositiveInt(requireNext(args, i, arg), arg);
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return options;
}

function printHeader(): void {
  section("Serbian Ankii Generator setup");
  console.log("This command downloads third-party raw sources and builds local data/ indexes.");
  console.log("Expected disk usage: several GB for raw files plus generated indexes.");
}

function printLicenseNotice(): void {
  console.log("");
  console.log("Third-party data is not MIT-licensed. See THIRD_PARTY_DATA.md.");
  console.log("PanLex-derived files have a documented license conflict; review before redistribution.");
}

async function confirmInteractive(): Promise<void> {
  const rl = createInterface({ input, output });
  const answer = await rl.question("Continue downloading third-party data? Type 'yes': ");
  rl.close();
  if (answer.trim().toLowerCase() !== "yes") {
    throw new Error("Setup cancelled.");
  }
}

function printDryRun(): void {
  section("dry run downloads");
  for (const item of DOWNLOADS) {
    console.log(`${item.id}`);
    console.log(`  url: ${item.url}`);
    console.log(`  out: ${resolveOutputPath(item)}`);
  }

  section("dry run build steps");
  for (const step of BUILD_STEPS) {
    console.log(`${step.id}: ${step.command} ${step.args.join(" ")}`);
  }
}

function printHelp(): void {
  console.log(`Usage:
  npm run setup
  npm run bootstrap:data
  node scripts/bootstrap-data.ts [options]

Options:
  --yes, -y          Do not ask for confirmation.
  --force           Re-download and rebuild/extract raw files.
  --dry-run         Print planned downloads/build steps only.
  --download-only   Download and extract raw sources, skip data build.
  --build-only      Skip downloads, build from existing raw/.
  --skip-download   Skip download phase.
  --skip-build      Skip build phase.
  --skip-audit      Skip final noun paradigm audit.
  --download-retries <n>
                    Download attempts per file. Default: ${DEFAULT_DOWNLOAD_RETRIES}.
`);
}

function section(title: string): void {
  console.log("");
  console.log(`== ${title} ==`);
}

function relative(path: string): string {
  return path.replace(`${ROOT}\\`, "").replace(`${ROOT}/`, "");
}

function retryDelayMs(attempt: number): number {
  return DOWNLOAD_RETRY_DELAYS_MS[Math.min(attempt - 1, DOWNLOAD_RETRY_DELAYS_MS.length - 1)];
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function formatError(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function requireNext(args: string[], index: number, arg: string): string {
  const next = args[index + 1];
  if (!next) {
    throw new Error(`${arg} requires a value`);
  }
  return next;
}

function parsePositiveInt(value: string, arg: string): number {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < 1) {
    throw new Error(`${arg} must be a positive integer`);
  }
  return parsed;
}

function nodeBin(): string {
  return process.execPath;
}

function tarBin(): string {
  return process.platform === "win32" ? "tar.exe" : "tar";
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error("");
  console.error(`setup failed: ${message}`);
  process.exit(1);
});
