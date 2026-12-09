FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json ./
COPY server.js ./
COPY src ./src
COPY public ./public
RUN if [ ! -f /app/public/sample.mp4 ]; then ffmpeg -y -v error -f lavfi -i "testsrc2=size=1280x720:rate=24:duration=5" -f lavfi -i "sine=frequency=440:duration=5" -c:v libx264 -preset veryfast -crf 28 -pix_fmt yuv420p -c:a aac -b:a 96k -shortest /app/public/sample.mp4; fi
RUN mkdir -p /app/tmp && chown -R node:node /app
USER node
ENV PORT=4173 HOST=0.0.0.0 TMP_DIR=/app/tmp
EXPOSE 4173
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||4173)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server.js"]
