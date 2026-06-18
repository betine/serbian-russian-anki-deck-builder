export {};

const RU_TO_LAT: Record<string, string> = {
  а: "a",
  б: "b",
  в: "v",
  г: "g",
  д: "d",
  е: "e",
  ё: "e",
  ж: "ž",
  з: "z",
  и: "i",
  й: "j",
  к: "k",
  л: "l",
  м: "m",
  н: "n",
  о: "o",
  п: "p",
  р: "r",
  с: "s",
  т: "t",
  у: "u",
  ф: "f",
  х: "h",
  ц: "c",
  ч: "č",
  ш: "š",
  щ: "šč",
  ы: "y",
  э: "e",
  ю: "ju",
  я: "ja",
  ъ: "",
  ь: "",
};

export function normalizeRussian(value: string | undefined): string {
  return (value ?? "")
    .normalize("NFC")
    .trim()
    .replace(/\s+/gu, " ")
    .toLocaleLowerCase("ru")
    .replace(/ё/gu, "е");
}

export function russianToLatin(value: string | undefined): string {
  return [...normalizeRussian(value)].map((char) => RU_TO_LAT[char] ?? char).join("");
}
