FROM node:22-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev --ignore-scripts && mkdir /data && chown node:node /data
COPY api.js queue.js templates.js server.js techderbywhitelogo.webp ./
ENV HOST=0.0.0.0 EMAIL_DB=/data/mail.sqlite
USER node
EXPOSE 8080
CMD ["node","server.js"]
