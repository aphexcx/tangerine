import * as schema from "./schema.js";
import { createSqlite } from "./sqlite.js";

export type Db = ReturnType<typeof createDb>["db"];
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export type StorageDb = Db | Tx;

export function createDb(path: string) {
  return createSqlite(path);
}

export { schema };
