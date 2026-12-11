import { createPool, migrate } from "./database.js";

const pool = createPool(process.env.DEMO_DATABASE_URL ?? "");
try {
  await migrate(pool);
} finally {
  await pool.end();
}
