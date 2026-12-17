# The image the demo stack (compose.yaml, service `cloud`) runs Brainz Cloud in:
# Node 26 LTS (the repo's .nvmrc) pinned by digest, plus CA certificates, which
# the slim image does not ship and without which workerd (wrangler dev) will
# not start. Pinned so every host — this machine, a fresh AWS docker box —
# builds the same image; bump the digest on purpose, not by a re-pull.
#
# The build context is this directory alone, so nothing of the repo is sent:
# compose mounts the worktree at /repo at run time.
FROM node:26-bookworm-slim@sha256:4a5807762790d6e489c993634938788d597859e636be4c5219f4f3690119ba2f

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates \
 && rm -rf /var/lib/apt/lists/*
