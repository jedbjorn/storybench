# Legacy Storybench

This repository is retired. We no longer accept issues or pull requests here.
Development continues in [Storybench Next](https://github.com/jedbjorn/storybench-next).
The instructions below are for anyone maintaining a fork of the original app.

## Development setup

Storybench targets Node.js 24 or newer. From a clean clone:

```sh
npm ci
npm test
npm run lint
```

- `npm test` runs the Node test suite.
- `npm run lint` rebuilds the browser editor bundle and syntax-checks the
  declared server, browser, CLI and runtime entry points.

Development commands do not install or start the user service. Exercise
installer and lifecycle work only with disposable XDG paths, data, ports and a
namespaced unit. Because `systemd --user` reads units only from its own
configuration directory, a disposable `XDG_CONFIG_HOME` needs
`STORYBENCH_UNIT_DIR` set to a directory the live manager searches (for example
`$XDG_RUNTIME_DIR/systemd/user`), plus `STORYBENCH_UNIT_NAME` for the
namespaced unit.

See [README.md](README.md) for the full install, lifecycle and architecture
description.

## Licensing

Storybench is released under the [MIT License](LICENSE).

## Credits

Storybench is built with [Subfloor](https://subfloor.designs-os.com), an
open-source meta-harness for running coding agents against a repository.
