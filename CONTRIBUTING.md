# Contributing to codepusher

Thanks for taking a look. Bug reports, fixes and reports from people trying codepusher in a real app are all welcome. For anything bigger than a small fix, open an issue first so we can agree on the approach before you spend time on it.

## Repository layout

| Folder | What's in it | Language |
| --- | --- | --- |
| `server/` | HTTP API, SQLite database, package storage | Node.js |
| `cli/` | The `codepusher` command | Node.js |
| `sdk/android/` | Android library, also used by the React Native module | Kotlin |
| `sdk/ios/` | iOS library, also used by the React Native module. `Package.swift` at the root points here. | Swift |
| `sdk/flutter/` | Flutter and Dart package | Dart |
| `sdk/react-native/` | JavaScript API plus thin native modules over the Android and iOS libraries | JavaScript, Kotlin, Swift |

## Running the tests

Server and CLI (Node.js 22.13 or newer). The CLI tests start a real server in the same process, so install the server first:

```sh
cd server && npm ci && npm test
cd ../cli && npm ci && npm test
cd ../sdk/react-native && npm test
```

The SDKs need their own toolchains. If you don't have one installed, the Docker commands next to each one run the same tests CI runs. Run them from the repository root.

```sh
# Flutter / Dart
cd sdk/flutter && dart pub get && dart analyze && dart test
docker run --rm -v "$PWD/sdk/flutter:/src" -w /src dart:stable sh -c "dart pub get && dart test"

# Swift (runs on Linux too)
swift test
docker run --rm -v "$PWD:/src" -w /src swift:6.0-jammy swift test

# Android (needs JDK 17 and the Android SDK)
cd sdk/android && ./gradlew test
```

## Things to keep in step

Some code exists once per platform, and it has to behave the same everywhere.

The update protocol is the JSON the server sends from `/v1/update-check` and accepts at `/v1/report`. If you rename or add a field, change the server, all three SDKs and their fake servers in the tests in the same pull request.

The install state lives in each SDK's `launch()`, `download()`, `applyPending()` and `notifyAppReady()`. It covers when a download becomes active, when a package counts as failed, and which package the app falls back to. The Kotlin, Swift and Dart versions mirror each other, and so do their tests. A change to one needs the same change and the same test in the other two.

## Style

- Keep dependencies few. The server has one (`semver`) and the CLI has one (`fflate`). Ask in an issue before adding another.
- Follow the formatting of the file you're editing. There is no formatter config yet, so please don't reformat code you aren't changing.
- Write comments for the reason behind something, not for what the next line does.
- New behaviour needs a test. Bug fixes need a test that fails without the fix.

## Pull requests

- Keep each pull request to one change.
- Say what you changed and how you checked it. If you tried it in an app, say which platform and versions.
- CI runs the server, CLI and all SDK tests. It needs to pass before merging.

## Security issues

Please don't open a public issue for a security problem. Use the "Report a vulnerability" button on the repository's Security tab so it can be fixed before it is public.
