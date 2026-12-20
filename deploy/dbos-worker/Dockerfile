# NeurOs DBOS scheduled feed-generation worker for xcura v1.1.
# Targets Supabase Cloud PostgreSQL via runtime DATABASE_URL (?sslmode=require).
# Never bake secrets or credentials into this image.

FROM node:22-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates tzdata \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Install deterministic dependencies (devDependencies retained for tsx worker runner).
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts

# Copy only runtime worker code, schemas, migrations, seed data, and NeurOs manifest.
COPY tsconfig.json neuros.yaml ./
COPY migrations ./migrations
COPY schemas ./schemas
COPY seed ./seed
COPY src ./src

# Hard constraints: $0 paid inference budget, zero paid fallback, <=25 daily caps.
ENV NODE_ENV=production \
    TZ=America/Los_Angeles \
    XCURA_TIMEZONE=America/Los_Angeles \
    XCURA_PAID_INFERENCE_BUDGET_USD=0 \
    XCURA_PAID_FALLBACK=false \
    XCURA_DAILY_NEW_BRIEFS_MAX=25 \
    XCURA_DAILY_FIRST_PUBLICATIONS_MAX=25

RUN chown -R node:node /app
USER node

ENTRYPOINT ["npm", "run", "worker:run", "--"]
CMD ["--once"]
