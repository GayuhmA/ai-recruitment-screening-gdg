# Multi-stage build for AI Recruitment API
FROM node:20-alpine AS builder

WORKDIR /app

# Copy package files
COPY package*.json ./
COPY apps/api/package*.json ./apps/api/

# Install all dependencies (including dev dependencies for build)
RUN npm install

# Copy Prisma schema
COPY apps/api/prisma ./apps/api/prisma

# Generate Prisma Client
RUN cd apps/api && npx prisma generate

# Copy TypeScript config and source code
COPY apps/api/tsconfig*.json ./apps/api/
COPY apps/api/src ./apps/api/src

# Remove test files and utils.ts (tailwind utility, not needed in backend)
RUN rm -f apps/api/src/lib/utils.ts && \
    find apps/api/src -name '*.spec.ts' -delete && \
    find apps/api/src -name '*.test.ts' -delete

# Build TypeScript
RUN cd apps/api && npm run build

# Production stage
FROM node:20-alpine

WORKDIR /app

# Copy package files
COPY package*.json ./
COPY apps/api/package*.json ./apps/api/

# Install production dependencies only (the prisma CLI is one, so start.sh never downloads it)
RUN npm install --omit=dev

# Generate the Prisma Client at build time: generate needs only the schema, not DATABASE_URL.
# Doing it here instead of at every start cut ~30 s from each cold start on Render's free plan.
COPY apps/api/prisma ./apps/api/prisma
RUN cd apps/api && npx prisma generate

COPY apps/api/start.sh ./apps/api/start.sh
COPY apps/api/scripts ./apps/api/scripts
COPY --from=builder /app/apps/api/dist ./apps/api/dist

# Make start script executable
RUN chmod +x ./apps/api/start.sh

# Expose port
EXPOSE 3000

# Set working directory to API
WORKDIR /app/apps/api

# Use start script with better error handling
CMD ["./start.sh"]
