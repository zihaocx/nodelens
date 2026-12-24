FROM node:24-alpine

# NodeLens 零第三方依赖，只需要 Node 运行时（>=22.5，推荐 24；依赖内置 node:sqlite）
WORKDIR /app

COPY server/ /app/server/
COPY agent/ /app/agent/
COPY scripts/ /app/scripts/
COPY CHANGELOG.md /app/CHANGELOG.md

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=5000 \
    DATA_DIR=/data

RUN mkdir -p /data
VOLUME ["/data"]
EXPOSE 5000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||5000)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server/src/server.js"]
