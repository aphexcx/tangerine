import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const PATH = fileURLToPath(new URL("../../docs/headless/schema.json", import.meta.url));

export async function committedSchema(): Promise<unknown> {
  try {
    return JSON.parse(await readFile(PATH, "utf8")) as unknown;
  } catch {
    return null;
  }
}

export async function commitSchema(value: unknown): Promise<void> {
  await writeFile(PATH, `${JSON.stringify(value, null, 2)}\n`);
}
