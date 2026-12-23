FROM node:24-alpine

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src ./src

RUN mkdir /data && chown node:node /data
ENV CODEPUSHER_DATA_DIR=/data
VOLUME /data
EXPOSE 3000

USER node
CMD ["node", "--disable-warning=ExperimentalWarning", "src/index.js"]
