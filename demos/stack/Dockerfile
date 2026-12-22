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

# Run as the image's own unprivileged `node` user (uid/gid 1000), never root.
# compose.yaml still overrides it with the caller's uid/gid (`user:`), so files
# written into the mounted worktree stay the caller's; /state and /home/node are
# mode-1777 tmpfs mounts there, writable by either.
USER node

# Healthy once the app answers /login (wrangler applies the D1 migrations and
# starts first, hence the long start period). Plain Node fetch: the slim image
# has no curl. compose.yaml passes BRAINZ_DEMOS_PORT in; 8800 is its default.
HEALTHCHECK --interval=10s --timeout=5s --start-period=120s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.BRAINZ_DEMOS_PORT || '8800') + '/login', { redirect: 'manual' }).then((r) => process.exit(r.status < 500 ? 0 : 1), () => process.exit(1))"
