ARG PYTHON_BASE_IMAGE
FROM ${PYTHON_BASE_IMAGE} AS server
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_DISABLE_PIP_VERSION_CHECK=1
WORKDIR /app
COPY server-source/server/requirements.lock ./
RUN python -m pip install --no-cache-dir --only-binary=:all: --require-hashes -r requirements.lock
RUN groupadd --gid 10001 akfes && useradd --no-create-home --uid 10001 --gid akfes akfes \
    && install -d -m 0700 -o akfes -g akfes /run/akfes-local /app/encrypted-files
COPY server-source/deploy/windows-local/prepare_local.py /opt/akfes-local/prepare_local.py
COPY --chmod=0755 server-source/deploy/windows-local/entrypoint.sh /opt/akfes-local/entrypoint.sh
COPY server-source/server/app ./app
USER akfes
ENTRYPOINT ["/opt/akfes-local/entrypoint.sh"]

FROM node:22-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a AS client
WORKDIR /client
COPY client-source/client/package.json client-source/client/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY client-source/client/tsconfig.json client-source/client/vite.config.ts client-source/client/index.html ./
COPY client-source/client/public ./public
COPY client-source/client/src ./src
# The local build resolves loopback endpoints to the current page origin,
# including the selected host port. All browser traffic goes through nginx.
ENV VITE_AKFES_LOCAL_TEST_BUILD=true VITE_AKFES_API_BASE=http://127.0.0.1 \
    VITE_AKFES_AUTH_BASE=http://127.0.0.1 VITE_AKFES_WS_BASE=ws://127.0.0.1
ARG AKFES_WEB_SAME_ORIGIN=false
ENV VITE_AKFES_WEB_SAME_ORIGIN=${AKFES_WEB_SAME_ORIGIN}
RUN npm run build

FROM nginx:stable-alpine@sha256:8eb2b5540eae779603cc3db84b3986a15ecb5308b54303146eee9837c137b51a AS web-base
COPY server-source/deploy/windows-local/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=client /client/dist/ /usr/share/nginx/html/

FROM web-base AS friend-web
RUN rm /etc/nginx/conf.d/default.conf
COPY server-source/deploy/macos-local/friend.nginx.template /etc/nginx/templates/default.conf.template
COPY --chmod=0755 server-source/deploy/macos-local/19-validate-friend.sh /docker-entrypoint.d/19-validate-friend.sh

FROM web-base AS web
