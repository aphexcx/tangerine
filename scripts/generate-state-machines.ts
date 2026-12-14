import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

function lifecycleFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return lifecycleFiles(path);
    return entry.isFile() && entry.name.endsWith("-lifecycle.ts") ? [path] : [];
  });
}

const outputDirectory = "docs/state-machines";
const files: Record<string, string> = {};
const names: string[] = [];
for (const path of lifecycleFiles("src").sort()) {
  const name = basename(path, "-lifecycle.ts");
  if (names.includes(name)) throw new Error(`Duplicate lifecycle name: ${name}`);
  names.push(name);
  const machine: {
    transitions: readonly { from: string; event: string; to: string }[];
    description?: string;
  } = await import(pathToFileURL(resolve(path)).href);
  const title = name.replaceAll("-", " ").replace(/^./, (letter) => letter.toUpperCase());
  files[join(outputDirectory, `${name}.md`)] =
    `# ${title} lifecycle\n\n${machine.description ? `${machine.description}\n\n` : ""}\`\`\`mermaid\nstateDiagram-v2\n${machine.transitions.map(({ from, event, to }) => `    ${from} --> ${to}: ${event}`).join("\n")}\n\`\`\`\n`;
}
files[join(outputDirectory, "README.md")] =
  `# State machines\n\n${names.map((name) => `- [${name.replaceAll("-", " ").replace(/^./, (letter) => letter.toUpperCase())}](${name}.md)`).join("\n")}\n`;

const check = process.argv.includes("--check");
if (!check) mkdirSync(outputDirectory, { recursive: true });
let drift = false;
for (const [path, content] of Object.entries(files)) {
  if (!check) {
    writeFileSync(path, content);
    continue;
  }
  let existing: string | undefined;
  try {
    existing = readFileSync(path, "utf8");
  } catch {
    existing = undefined;
  }
  if (existing !== content) {
    console.error(`Generated state machine documentation differs: ${path}`);
    drift = true;
  }
}
let existingFiles: string[] = [];
try {
  existingFiles = readdirSync(outputDirectory).filter((name) => name.endsWith(".md"));
} catch {
  if (check) drift = true;
}
for (const name of existingFiles) {
  const path = join(outputDirectory, name);
  if (path in files) continue;
  console.error(`Unexpected generated state machine documentation: ${path}`);
  drift = true;
}
if (drift) process.exitCode = 1;
