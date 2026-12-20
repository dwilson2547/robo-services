# The CANStream website: a static React build served by unprivileged nginx. The sign-in server's
# addresses come from the environment at start (nginx/default.conf.template writes /config.json).
FROM node:22-alpine AS build
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json vite.config.ts index.html ./
COPY public public
COPY src src
# public/config.json is the `npm run dev` one; the image serves its own from the environment
RUN npm run build && rm dist/config.json

FROM nginxinc/nginx-unprivileged:1.27-alpine
ENV CANSTREAM_AUTHORIZE_URL=https://auth.danwils.com/application/o/authorize/ \
    CANSTREAM_TOKEN_URL=https://auth.danwils.com/application/o/token/ \
    CANSTREAM_REVOKE_URL=https://auth.danwils.com/application/o/revoke/ \
    CANSTREAM_CLIENT_ID=phone-gateway \
    CANSTREAM_AUTH_ORIGIN=https://auth.danwils.com \
    NGINX_ENVSUBST_FILTER=^CANSTREAM_
COPY nginx/ /etc/nginx/templates/
COPY --from=build /src/dist /usr/share/nginx/html
EXPOSE 8080
