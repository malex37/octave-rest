FROM node:latest

# GNU Octave has no official arm64 image on Docker Hub (gnuoctave/octave and
# mtmiller/octave are both amd64-only), so it's installed via apt instead.
# Debian's "octave" package hard-depends on its Qt GUI even though this app
# only ever spawns the headless octave-cli binary -- there's no slimmer
# package split upstream.
RUN apt-get update && apt-get install -y --no-install-recommends octave \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY . .
RUN npm run build

EXPOSE 3000
CMD ["node", "dist/main"]
