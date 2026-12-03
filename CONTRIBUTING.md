# Contributing

Bug reports, fixes and translations are welcome.

## Getting started

- Build and install from source: see [Installation](README.md#from-source).
- Translations: see [po/README.md](po/README.md).
- Tests: see [tests/README.md](tests/README.md).

### Dev container

The repository includes a [dev container](.devcontainer/devcontainer.json) with Node.js and the
GNOME tooling (`gnome-extensions`, `glib-compile-schemas`, `gettext`), so you can run tests, pack
the extension and regenerate translations without touching your host GNOME installation.

Open the folder in VS Code and choose **Reopen in Container** (or run
`devcontainer up --workspace-folder .`). The container installs dependencies and compiles the
GSettings schema automatically.

```bash
make test        # Jest unit tests
make build       # produces <uuid>.shell-extension.zip
make update-pot  # regenerate the translation template
```

The container has no GNOME session, so `make install`/`make enable` and manual runtime testing
must be done on the host. Unit tests mock all `gi://` and `resource://` modules and run fully
inside the container.

## Making changes

- Keep pull requests focused on one concern.
- Wrap user-visible strings in `_()`, then run `make update-pot`.
- Anything created in `enable()` (signals, timeouts, D-Bus proxies) must be released in `disable()`.
- After editing the GSettings schema, run `glib-compile-schemas schemas/`.

## Tests

Tests for changes are highly encouraged. Add or update a test in `tests/` for every behavior change or bug fix in `lib/`, and make sure `make test` passes before opening a pull request.

GNOME modules (`gi://`, `resource://`) are mocked in `tests/__mocks__/`. If your code imports a new one, add a mock and a `moduleNameMapper` entry in `package.json`.

## Pull requests

Describe what changed and why, include a screenshot for UI changes, and note the GNOME Shell version you tested on.

## Translations

This extension supports internationalization (i18n) using gettext. All user-facing strings can be translated. For detailed instructions on translations to new languages, see [po/README.md](po/README.md).
