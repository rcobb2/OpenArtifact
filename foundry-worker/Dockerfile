FROM node:22-alpine

# Chromium renders app previews; poppler-utils reads PDFs; the fonts keep text
# and emoji from turning into tofu boxes in screenshots.
RUN apk add --no-cache chromium font-noto font-noto-emoji poppler-utils

WORKDIR /app
COPY package.json server.js ./
RUN npm install --omit=dev

ENV PORT=8090 NODE_NO_WARNINGS=1
EXPOSE 8090

USER node
CMD ["node", "server.js"]
