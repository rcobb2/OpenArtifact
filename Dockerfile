FROM node:22-alpine
RUN apk add --no-cache git

WORKDIR /app
COPY server.js metrics.js package.json ./
COPY public ./public
COPY seed ./seed

ENV DATA_DIR=/data PORT=4747 NODE_NO_WARNINGS=1
# A new named volume copies this directory's ownership; without it /data is
# root-owned and the gallery, running as `node`, cannot write.
RUN mkdir -p /data && chown node:node /data
VOLUME /data
EXPOSE 4747

USER node
CMD ["node", "server.js"]
