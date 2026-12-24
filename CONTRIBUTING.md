# Contributing

Thank you for contributing. Issues and pull requests in English or German are welcome. For a
larger change, open an issue first, so that we can agree on the direction before you put work into it.

## Set up

You need Node.js 22.12 or newer and the source of [werkbank](https://github.com/ittrail/werkbank) next to
this repository, and `npm ci` in both: the language between app and proxy exists only once, there. The
[README](README.md#building) has the commands.

## Checks

Run these before you open a pull request:

```sh
npm run typecheck
npm test
npm run build
```

The tests start their own proxy on this computer. `npm run build` looks for an access code and a password
in your home folder and does without them if there are none.

If you change the pages in `seiten/`, look at them in German and English, light and dark, wide and
narrow. If you change how devices and proxy talk to each other, also run the tests of `werkbank`.

This repository has no build pipeline. The maintainers run the checks and build the releases on
their own machines.

## Rules

- Older versions of Werkbank keep working with a new proxy. Extend the protocol only with what they ignore.
- One file, one library, no database. A new dependency needs a very good reason.
- The proxy stores and logs no names, no content and no IP addresses, and at most the first four characters of a
  device ID.
- Everything a stranger can send has a limit, and every limit has a test.
- Every text a person sees exists in German and English. The German one is written with "du",
  the English one in British spelling, both short and without advertising.
- Comments in the code and the documents in `docs/` are in German; names in the code are mostly
  English. Keep to what the file around your change does. If you write no German, comment in English.
- No values of real installations: no names, addresses, paths, invitation links, access codes or
  keys in code, tests, documents or pictures. Examples are made up.
- A new dependency needs a licence that fits the MIT licence. Add it to
  [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md) if it ships with the product.
- Commit messages start with a prefix such as `feat:`, `fix:`, `docs:` or `test:` and say what
  changes for the person using it.

## Security and licence

Report a suspected vulnerability privately, see [SECURITY.md](SECURITY.md).

By contributing, you agree that your contribution is under the project's [MIT licence](LICENSE).
