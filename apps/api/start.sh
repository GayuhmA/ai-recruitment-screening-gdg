#!/bin/sh
set -e

echo "🔍 Checking environment..."
if [ -z "$DATABASE_URL" ]; then
  echo "❌ ERROR: DATABASE_URL is not set!"
  exit 1
fi

echo "✅ DATABASE_URL is set"

# Starting the Prisma CLI costs ~20 s on a 0.1 CPU instance, so it runs only when a migration is
# pending. Exit code 0 = up to date; anything else (pending, or the check failed) runs the migration.
if node scripts/migrations-up-to-date.mjs; then
  echo "✅ Database schema is up to date"
else
  echo "🔄 Running database migrations..."
  npx --no-install prisma migrate deploy
fi

echo "🚀 Starting server..."
exec node dist/server.js
