/**
 * CLI compatibility entry point for the migration health check.
 *
 * The implementation lives under src/lib so application code can use it
 * without importing outside tsconfig.json's rootDir. Keep this path stable
 * for the existing npm scripts and test imports. Run locally with
 * `npm run db:migration-health`; DATABASE_URL may come from the environment
 * or a local `.env` file.
 */

import dotenv from "dotenv";

import { runMigrationHealthCli } from "../src/lib/migration-health";

dotenv.config();

export * from "../src/lib/migration-health";

if (typeof require !== "undefined" && require.main === module) {
  runMigrationHealthCli(process.argv);
}
