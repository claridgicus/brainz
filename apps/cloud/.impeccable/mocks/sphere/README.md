# Gource sphere mocks (decision-gource-sphere)

`sphere.html?v=a|b|c` (a = shells by type, the one James picked; b = by hop; c = the click view).
Browsers block ES modules over `file://`, so serve the repo root and open it over http:

    npx serve . -l 5050   # from the repo root, then open http://localhost:5050/apps/cloud/.impeccable/mocks/sphere/sphere.html?v=a

`capture.mjs` re-renders the PNGs (WebGL: run it on a GPU box via `MREMOTE_GPU=1 mremote`).
