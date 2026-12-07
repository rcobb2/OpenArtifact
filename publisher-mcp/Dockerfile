FROM node:22-alpine

WORKDIR /app
COPY package.json server.js identity.js tokens.js deploy.js google.js colgate.js studio.js studio.html frameguard.js ./
COPY brand ./brand

ENV PORT=8080 TOKEN_DATA_DIR=/data NODE_NO_WARNINGS=1
# A new named volume copies this directory's ownership; without it /data is
# root-owned and the server, running as `node`, cannot write.
RUN mkdir -p /data && chown node:node /data
VOLUME /data
EXPOSE 8080

USER node
CMD ["node", "server.js"]
