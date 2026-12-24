# Changelog

## 1.2.1

The first version published on GitHub. Earlier ones were only used internally; the list says what
changed since then.

- Open to everyone: limits for each address and for all together, fair places when it is full, and places set
  aside for signing in.
- Memory stays limited: fixed buffers for each connection, a speed limit for each address, and if memory still runs short,
  blocked connections go first. Whoever sends little gets a turn first.
- If the clock of the computer is set, all connections carry on.
- Two access codes side by side: a public one that is built into Werkbank, and the operator's own.
- `/statistik` shows amounts for each day and month and why devices were turned away, behind a password
  of its own. It only contains totals.
- Passes on the signature with which a device disconnects, so that nobody can fake it, the proxy included.
- The page behind an invitation link also leads to the apps for iOS and Android.
