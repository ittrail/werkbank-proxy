# Third-party notices

The proxy itself is under the [MIT licence](LICENSE).

| Part | Version | Licence | Source |
|---|---|---|---|
| ws, bundled into `start.cjs` | 8.23.4 | MIT | <https://github.com/websockets/ws> |

`npm run build` writes both licence texts to `paket/app/LIZENZEN.txt`.

The `Dockerfile` copies Node.js (MIT and others) and the libraries it loads, musl (MIT) and the GCC
runtime (GPL-3.0-or-later with the GCC runtime exception), from the image `node:22-alpine`. We publish no
image. If you pass on one that you built, add their licence texts.

esbuild and TypeScript are only used for building.
