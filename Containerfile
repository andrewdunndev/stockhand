FROM scratch
ARG VERSION=dev
ARG TARGETARCH=amd64
LABEL org.opencontainers.image.source="https://gitlab.com/dunn.dev/stockhand" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.description="A Bazel remote cache for one site"
COPY dist/stockhand-linux-${TARGETARCH} /stockhand
USER 65532:65532
VOLUME /data
EXPOSE 8080
ENTRYPOINT ["/stockhand"]
CMD ["serve", "/etc/stockhand/config.json"]
