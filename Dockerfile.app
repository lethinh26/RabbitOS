FROM node:26.15.0-trixie-slim@sha256:d1bc497dd8ceb2b022365a924f667bca16d1cfe64079911ede70f426a8346818 AS build
WORKDIR /app
RUN npm install -g pnpm@11.24.0
# Only font data crosses the stage boundary, to render Vietnamese rank cards
# on the minimal runtime without installing build tools or OS packages there.
RUN apt-get update && apt-get install -y --no-install-recommends fonts-dejavu-core && rm -rf /var/lib/apt/lists/* \
    && printf '%s\n' '<?xml version="1.0"?><fontconfig><dir>/app/fonts</dir><cachedir>/tmp/rabbit-fontconfig</cachedir></fontconfig>' > /app/fonts.conf
COPY . .
RUN pnpm install --frozen-lockfile && pnpm build && CI=true pnpm install --prod --frozen-lockfile
# Debian 13/glibc on both stages preserves the sharp native addon ABI.
# Distroless supplies Node without the vulnerable bundled npm/node-tar or
# unnecessary shell, package manager and build utilities.
FROM gcr.io/distroless/nodejs26-debian13:nonroot@sha256:98f3e55809fbef854a14bbcfc7a83e70906ff818643b60ff1c997a1c9ff49ac9
WORKDIR /app
ENV NODE_ENV=production APP_ENV=production RABBIT_MIGRATIONS_DIR=/app/packages/database/migrations \
    PATH=/nodejs/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    FONTCONFIG_FILE=/app/fonts.conf
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/packages/database/migrations ./packages/database/migrations
COPY --from=build /app/dist ./dist
COPY --from=build /app/package.json ./package.json
COPY --from=build /usr/share/fonts/truetype/dejavu/ ./fonts/
COPY --from=build /usr/share/doc/fonts-dejavu-core/copyright ./fonts/LICENSE
COPY --from=build /app/fonts.conf ./fonts.conf
USER 65532:65532
# Compose uses explicit node commands for API, worker, bot and migration.
ENTRYPOINT []
# Fail the build if the native addon, font rendering, version or nonroot
# runtime is broken. No network, credentials or external service is needed.
RUN ["node","--input-type=commonjs","-e","const assert=require('node:assert/strict'); const fs=require('node:fs'); const sharp=require('sharp'); assert.equal(process.versions.node,'26.15.0'); assert.equal(process.getuid(),65532); assert(!fs.existsSync('/usr/local/lib/node_modules/npm')); (async()=>{const svg=Buffer.from('<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"200\" height=\"60\"><rect width=\"200\" height=\"60\" fill=\"white\"/><text x=\"8\" y=\"40\" font-family=\"sans-serif\" font-size=\"28\" fill=\"black\">Thỏ Việt</text></svg>'); const png=await sharp(svg).png().toBuffer(); const {data,info}=await sharp(png).removeAlpha().raw().toBuffer({resolveWithObject:true}); assert.equal(info.width,200); assert.equal(info.height,60); assert(data.some(v=>v<128),'font rendering produced blank image'); console.log('Nonroot Node 26.15.0 and sharp Vietnamese PNG smoke passed');})().catch(e=>{console.error(e);process.exitCode=1;});"]
EXPOSE 3000
CMD ["node","dist/apps/api/src/index.js"]
