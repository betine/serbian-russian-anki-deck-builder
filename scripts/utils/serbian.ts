export {};

const CYR_TO_LAT: Record<string, string> = {
  а: "a",
  б: "b",
  в: "v",
  г: "g",
  д: "d",
  ђ: "đ",
  е: "e",
  ж: "ž",
  з: "z",
  и: "i",
  ј: "j",
  к: "k",
  л: "l",
  љ: "lj",
  м: "m",
  н: "n",
  њ: "nj",
  о: "o",
  п: "p",
  р: "r",
  с: "s",
  т: "t",
  ћ: "ć",
  у: "u",
  ф: "f",
  х: "h",
  ц: "c",
  ч: "č",
  џ: "dž",
  ш: "š",
};

const LAT_TO_CYR_DIGRAPHS: Record<string, string> = {
  dž: "џ",
  lj: "љ",
  nj: "њ",
};

const LAT_TO_CYR_CHAR: Record<string, string> = Object.fromEntries(
  Object.entries(CYR_TO_LAT)
    .filter(([, latin]) => latin.length === 1)
    .flatMap(([cyrillic, latin]) => [
      [latin, cyrillic],
      [latin.toLocaleUpperCase("sr-Latn"), cyrillic.toLocaleUpperCase("sr-Cyrl")],
    ]),
);

const SERBIAN_ACCENT_MARKS = new Set(["\u0300", "\u0301", "\u0304", "\u0306", "\u030f", "\u0311"]);
const ACCENTABLE_BASE_LETTERS = new Set(["a", "e", "i", "o", "u", "r", "а", "е", "и", "о", "у", "р"]);
const SERBIAN_CYRILLIC_RE = /[А-Яа-яЂђЈјЉљЊњЋћЏџ]/gu;

export function normalizeWhitespace(value: string | undefined): string {
  return (value ?? "").normalize("NFC").replace(/\s+/gu, " ").trim();
}

export function stripSerbianAccentMarks(value: string): string {
  let result = "";

  for (const char of value.normalize("NFD")) {
    const previous = [...result].at(-1)?.toLowerCase();
    if (previous && ACCENTABLE_BASE_LETTERS.has(previous) && SERBIAN_ACCENT_MARKS.has(char)) {
      continue;
    }
    result += char;
  }

  return result.normalize("NFC");
}

export function cyrillicToLatin(value: string): string {
  const chars = [...value.normalize("NFD")];
  let result = "";

  for (let index = 0; index < chars.length; index += 1) {
    const char = chars[index];
    const lower = char.toLocaleLowerCase("sr-Cyrl");
    const mapped = CYR_TO_LAT[lower];
    if (!mapped) {
      result += char;
      continue;
    }

    if (char === lower) {
      result += mapped;
      continue;
    }

    result += mapped.length > 1 && nextMappedCyrillicLetterIsUppercase(chars, index)
      ? mapped.toLocaleUpperCase("sr-Latn")
      : capitalizeMapped(mapped);
  }

  return result.normalize("NFC");
}

export function latinToCyrillic(value: string): string {
  let result = "";
  const chars = [...value.normalize("NFC")];

  for (let index = 0; index < chars.length; index += 1) {
    const char = chars[index];
    const next = chars[index + 1] ?? "";
    const pair = `${char}${next}`.toLocaleLowerCase("sr");
    const digraph = LAT_TO_CYR_DIGRAPHS[pair];
    if (digraph) {
      result += isUppercaseLatin(char) ? digraph.toLocaleUpperCase("sr-Cyrl") : digraph;
      index += 1;
      continue;
    }

    const mapped = latinCharToCyrillic(char);
    if (!mapped) {
      result += char;
      continue;
    }
    result += mapped;
  }

  return result.normalize("NFC");
}

export function countSerbianCyrillic(value: string): number {
  return value.match(SERBIAN_CYRILLIC_RE)?.length ?? 0;
}

function capitalizeMapped(value: string): string {
  return value.length === 1
    ? value.toLocaleUpperCase("sr-Latn")
    : `${value[0].toLocaleUpperCase("sr-Latn")}${value.slice(1)}`;
}

function latinCharToCyrillic(char: string): string {
  const direct = LAT_TO_CYR_CHAR[char];
  if (direct) {
    return direct;
  }

  const decomposed = [...char.normalize("NFD")];
  if (decomposed.length <= 1) {
    return char;
  }

  const [base, ...marks] = decomposed;
  const mappedBase = LAT_TO_CYR_CHAR[base];
  return mappedBase ? `${mappedBase}${marks.join("")}` : char;
}

function nextMappedCyrillicLetterIsUppercase(chars: string[], currentIndex: number): boolean {
  for (let index = currentIndex + 1; index < chars.length; index += 1) {
    const char = chars[index];
    if (/^\p{Mark}$/u.test(char)) {
      continue;
    }
    const lower = char.toLocaleLowerCase("sr-Cyrl");
    return Boolean(CYR_TO_LAT[lower] && char !== lower);
  }
  return false;
}

function isUppercaseLatin(value: string | undefined): boolean {
  if (!value) {
    return false;
  }
  const lower = value.toLocaleLowerCase("sr-Latn");
  const upper = value.toLocaleUpperCase("sr-Latn");
  return value === upper && value !== lower;
}
