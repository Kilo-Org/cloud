FROM grafana/grafana-oss:13.0.1@sha256:0f86bada30d65ef9d0183b90c1e2682ac92d53d95da8bed322b984ea78a4a73a

USER root
RUN apk add --no-cache --upgrade ca-certificates nginx \
    && update-ca-certificates
USER 472

# Install ClickHouse datasource plugin for Analytics Engine.
# Pinned so rebuilds at the same git SHA produce the same artifact and a
# plugin takeover or bad release can't silently land on the next deploy.
RUN grafana cli plugins install vertamedia-clickhouse-datasource 3.4.11

# Copy Grafana config
COPY grafana.ini /etc/grafana/grafana.ini

# Copy provisioning configs and dashboards
COPY provisioning /etc/grafana/provisioning

# Front Grafana with a reverse proxy that requires the Worker's shared header.
COPY nginx.conf.template /etc/nginx/grafana-proxy.conf.template
COPY entrypoint.sh /usr/local/bin/kilo-ops-grafana-entrypoint.sh
USER root
RUN chmod +x /usr/local/bin/kilo-ops-grafana-entrypoint.sh
USER 472

ARG GRAFANA_CONTAINER_PORT=3000
EXPOSE ${GRAFANA_CONTAINER_PORT}
ENTRYPOINT ["/usr/local/bin/kilo-ops-grafana-entrypoint.sh"]
