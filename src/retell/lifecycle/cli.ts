import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { parseProtectedRetellNumbers } from "../protected-numbers.js";
import {
  assertDesignatedNumber,
  auditNumber,
  enrollmentSchema,
  enrollNumber,
  LifecycleReader,
} from "./policy.js";

export async function runLifecycle(args: string[], env = process.env): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    strict: true,
    options: {
      number: { type: "string" },
      file: { type: "string" },
      "agent-id": { type: "string" },
      "purchased-at": { type: "string" },
      "purchase-reference": { type: "string" },
      "confirm-test-number": { type: "string" },
      "confirm-existing-bindings": { type: "string" },
    },
  });
  const action = positionals[0] ?? "audit";
  if (
    positionals.length > 1 ||
    !["enroll", "audit", "release"].includes(action) ||
    !values.number ||
    !values.file
  )
    throw new Error("Use enroll|audit|release with --number and --file");
  const protectedNumbers = parseProtectedRetellNumbers(env.RETELL_PROTECTED_NUMBERS ?? "");
  assertDesignatedNumber(values.number, protectedNumbers);
  const reader = new LifecycleReader(env.RETELL_API_KEY ?? "", protectedNumbers);
  if (action === "enroll") {
    if (
      !values["agent-id"] ||
      !values["purchased-at"] ||
      !values["purchase-reference"] ||
      !values["confirm-test-number"]
    )
      throw new Error(
        "Enrollment requires agent ID, purchase timestamp/reference and exact test-number confirmation",
      );
    const enrollment = await enrollNumber(reader, {
      phoneNumber: values.number,
      agentId: values["agent-id"],
      purchasedAt: values["purchased-at"],
      purchaseReference: values["purchase-reference"],
      confirmTestNumber: values["confirm-test-number"],
      ...(values["confirm-existing-bindings"]
        ? { confirmExistingBindings: values["confirm-existing-bindings"] }
        : {}),
    });
    await writeFile(values.file, `${JSON.stringify(enrollment, null, 2)}\n`, {
      flag: "wx",
      mode: 0o600,
    });
    console.log(
      "Enrolled the designated test number locally. No provider configuration changed; release is disabled.",
    );
    return;
  }
  const enrollment = enrollmentSchema.parse(JSON.parse(await readFile(values.file, "utf8")));
  const audit = await auditNumber(reader, enrollment, values.number);
  console.log(JSON.stringify(audit, null, 2));
  if (action === "release")
    throw new Error("Release refused: complete activity coverage is unavailable");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runLifecycle(process.argv.slice(2)).catch(() => {
    console.error(
      "Lifecycle operation refused. Check enrollment, protected/foreign bindings, timestamps and API coverage. No number was changed or released.",
    );
    process.exitCode = 1;
  });
}
