FROM node:24-alpine

WORKDIR /app
COPY package.json ./
COPY server.js ./

EXPOSE 4001
ENV PORT=4001

CMD ["node", "server.js"]
