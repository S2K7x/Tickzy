import { createDatabase } from "@tickzy/db";
import { loadConfig } from "../config.ts";
import { createObjectStore } from "../lib/storage.ts";
import { readErasureLog, reapplyErasures } from "../modules/privacy/reapply.ts";

/**
 * node src/cli/reapply-erasures.ts   (docs/operations/runbooks/restore.md)
 *   REPLACED_OWNER_URL  owner URL of the database that was replaced: its erasure log is read, nothing is written
 *   DATABASE_OWNER_URL  owner URL of the restored database
 *   DATABASE_URL        app URL of the restored database; the other settings as for the server (storage)
 */
const { REPLACED_OWNER_URL, DATABASE_OWNER_URL } = process.env;
if (!REPLACED_OWNER_URL || !DATABASE_OWNER_URL) {
  console.error("REPLACED_OWNER_URL and DATABASE_OWNER_URL are required");
  process.exit(1);
}
const config = loadConfig();
const replaced = createDatabase(REPLACED_OWNER_URL, { max: 1 });
const owner = createDatabase(DATABASE_OWNER_URL, { max: 1 });
const app = createDatabase(config.DATABASE_URL, { max: 2 });
const log = await readErasureLog(replaced.db);
const result = await reapplyErasures({ app: app.db, owner: owner.db }, log, {
  files: createObjectStore(config),
  // Nothing is released at Slack or Postmark again: that happened with the first deletion.
  slack: null, postmarkAccount: null,
  log: (msg, err) => console.error(msg, err instanceof Error ? err.message : ""),
});
console.log(`erasure log: ${log.length} entries; erased again: ${result.contacts} people, ${result.workspaces} workspaces; not done: ${result.left.join(", ") || "none"}`);
await Promise.all([replaced, owner, app].map((d) => d.close()));
process.exit(result.left.length ? 1 : 0);
