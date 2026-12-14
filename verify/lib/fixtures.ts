import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { openingRequest } from "../fakes/opening.js";
import type { FixtureFile } from "../fakes/server.js";

const PHONE = /\+1\d{10}\b/g;
const SECRET_SHAPES = [
  /sk-ant-[A-Za-z0-9_-]{8,}/,
  /tg_live_[A-Za-z0-9_-]{8,}/,
  /wss?:\/\/[^"\s]*\/retell\/llm\//,
  /"x-api-key"/i,
];

export function fixtureProblems(dir: string, scenarioNames: readonly string[]): string[] {
  const problems: string[] = [];
  const files = new Set(readdirSync(dir).filter((f) => f.endsWith(".json")));
  for (const name of scenarioNames)
    if (!files.has(`${name}.json`))
      problems.push(`${name} has no fixture file; run pnpm verify record ${name}`);
  for (const file of files) {
    if (!scenarioNames.includes(file.slice(0, -5))) problems.push(`${file} belongs to no scenario`);
    const text = readFileSync(join(dir, file), "utf8");
    for (const match of text.matchAll(PHONE))
      if (!match[0].startsWith("+1555"))
        problems.push(`${file} holds a phone number outside +1555`);
    const entries = (JSON.parse(text) as FixtureFile).entries;
    for (const entry of entries) {
      if ("awaits" in entry || "discarded" in entry)
        problems.push(
          `legacy-opening-pin: ${file} ${entry.key}; choose openingOrder in the scenario`,
        );
      const opening = openingRequest(entry.request);
      if (
        opening?.kind === "router" &&
        !entries.some((e) => {
          const hold = openingRequest(e.request);
          return hold?.kind === "hold" && hold.callerText === opening.callerText;
        })
      )
        problems.push(`missing-opening-fixture: ${file} router ${entry.key} lacks hold reply`);
    }
    for (const shape of SECRET_SHAPES)
      if (shape.test(text))
        problems.push(`${file} holds a value shaped like a credential or socket URL`);
  }
  return problems;
}
