import { once } from "node:events";
import { createReadStream } from "node:fs";

export async function* readLines(file: string): AsyncGenerator<string> {
  const input = createReadStream(file, { encoding: "utf8", highWaterMark: 1024 * 1024 });
  let buffer = "";

  for await (const chunk of input) {
    buffer += chunk;
    let newline = buffer.indexOf("\n");
    while (newline !== -1) {
      const line = buffer.slice(0, newline).replace(/\r$/, "");
      buffer = buffer.slice(newline + 1);
      yield line;
      newline = buffer.indexOf("\n");
    }
  }

  if (buffer.length > 0) {
    yield buffer.replace(/\r$/, "");
  }
}

export async function writeJsonLine(out: NodeJS.WritableStream, value: unknown): Promise<void> {
  if (!out.write(`${JSON.stringify(value)}\n`)) {
    await once(out, "drain");
  }
}
