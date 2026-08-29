FROM node:24-alpine

WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev

COPY src ./src
COPY public ./public

ENV DATA_DIR=/data
ENV PORT=3333
EXPOSE 3333

CMD ["node", "src/index.js"]
