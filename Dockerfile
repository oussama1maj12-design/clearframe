# Optional: run Clearframe anywhere Docker runs.   docker build -t clearframe . && docker run -p 3000:3000 clearframe
FROM node:22-slim
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY server.js ./
COPY src ./src
COPY public ./public
ENV NODE_ENV=production PORT=3000
EXPOSE 3000
USER node
CMD ["node", "server.js"]
