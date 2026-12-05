// Exit 0 when every migration in prisma/migrations is applied; 1 otherwise (pending, or the check failed).
// Lets start.sh skip `prisma migrate deploy`, whose CLI start-up dominates cold starts on Render's free plan.
import { readdirSync } from 'node:fs';
import pg from 'pg';

const local = readdirSync(new URL('../prisma/migrations/', import.meta.url), { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name);

const client = new pg.Client({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 15000 });
try {
  await client.connect();
  const { rows } = await client.query(
    'SELECT migration_name FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL',
  );
  const applied = new Set(rows.map((r) => r.migration_name));
  const pending = local.filter((m) => !applied.has(m));
  if (pending.length) console.log(`Pending migrations: ${pending.join(', ')}`);
  process.exitCode = pending.length ? 1 : 0;
} catch (err) {
  console.log(`Migration check failed, running migrate deploy: ${err.message}`);
  process.exitCode = 1;
} finally {
  await client.end().catch(() => {});
}
