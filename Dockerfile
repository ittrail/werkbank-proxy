# Werkbank-Proxy. Erst bauen, dann das Image:
#   npm run build
#   docker build -t werkbank-proxy .
FROM node:22-alpine AS basis
# Node und genau die Bibliotheken, die es lädt. ldd nennt die Pfade selbst, denn Alpine verschiebt sie zwischen Versionen.
RUN set -e; mkdir -p /raus/usr/local/bin /leer/data; cp /usr/local/bin/node /raus/usr/local/bin/; \
    for f in $(ldd /usr/local/bin/node | grep -o '/[^ ]*\.so[^ ]*' | sort -u); do mkdir -p "/raus$(dirname "$f")"; cp -L "$f" "/raus$f"; done

# Keine Shell, kein npm, nichts sonst.
FROM scratch
COPY --from=basis /raus /
COPY paket/app /app
# Ein neues Volume übernimmt den Besitzer dieses Ordners. Ein eingehängter Ordner muss dem Benutzer 1000 gehören.
COPY --from=basis --chown=1000:1000 /leer /

ENV NODE_ENV=production PORT=3000 DATEN_ORDNER=/data
USER 1000:1000
WORKDIR /app
VOLUME /data
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD ["/usr/local/bin/node", "/app/start.cjs", "--gesund"]
ENTRYPOINT ["/usr/local/bin/node", "--max-old-space-size=192", "/app/start.cjs"]
