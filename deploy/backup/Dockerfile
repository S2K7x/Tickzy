# Daily database backup (ADR-065): pg_dump → encrypted with age → S3-compatible storage. Same major version as the server.
FROM postgres:17-alpine
RUN apk add --no-cache age rclone ca-certificates
ENV RCLONE_LOG_LEVEL=ERROR
COPY backup.sh restore.sh prepare-restore.sql /usr/local/bin/
RUN chmod 0755 /usr/local/bin/backup.sh /usr/local/bin/restore.sh
USER postgres
ENTRYPOINT []
CMD ["backup.sh"]
