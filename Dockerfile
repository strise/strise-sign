# A container image for SignuDoc, for hosts other than Vercel.
#
#   docker build -t signudoc .
#   docker run -p 3000:3000 -e DATABASE_URL=... -e APP_URL=... signudoc
#
# On start it applies any pending database migrations, then serves the app
# on $PORT (3000 unless the host sets it). See "Self-hosting somewhere else"
# in docs/self-hosting.md for the settings it needs.

FROM node:24-bookworm-slim AS build
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
# A self-contained server in .next/standalone, with only the node_modules
# it uses.
RUN NEXT_OUTPUT=standalone npm run build

FROM node:24-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    HOSTNAME=0.0.0.0 \
    PORT=3000

COPY --from=build /app/.next/standalone ./
COPY --from=build /app/.next/static ./.next/static
COPY --from=build /app/public ./public
# Read from disk when a finished PDF is drawn (src/lib/services/pdf-fonts.ts).
COPY --from=build /app/src/assets/fonts ./src/assets/fonts
COPY --from=build /app/node_modules/harfbuzzjs/dist/harfbuzz-subset.wasm ./node_modules/harfbuzzjs/dist/
# The migration runner and the migrations it applies on start.
COPY --from=build /app/db/migrate.mjs /app/db/database-url.mjs /app/db/cloud-sql.mjs ./db/
COPY --from=build /app/db/migrations ./db/migrations

# The app runs as the unprivileged node user. It may write only to the
# Next.js cache and to .data, where local disk storage keeps files.
RUN mkdir -p .next/cache .data && chown node:node .next/cache .data
USER node

EXPOSE 3000
CMD ["sh", "-c", "node db/migrate.mjs && exec node server.js"]
