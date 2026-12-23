# codepusher

codepusher is a self-hosted server, command line tool and set of SDKs for shipping updates to mobile apps without going through an app store release. It started as a replacement for Microsoft's CodePush, which went away when Microsoft retired App Center. CodePush only ever worked with React Native and Cordova. codepusher also has SDKs for Flutter, plain Android (Kotlin) and plain iOS (Swift).

You run the server yourself. Your data stays on your own machine, in one SQLite file and a folder of zip files.

## What an update can change

| Platform | What you can ship over the air |
| --- | --- |
| React Native | The JavaScript bundle and its assets. This is the same thing CodePush did. |
| Flutter | Files your app reads at runtime. Dart code is not included. |
| Android and iOS (native) | Files your app reads at runtime. Kotlin, Java and Swift code are not included. |

Flutter and native apps are compiled to machine code. Apple and Google only allow apps to download code that runs in an interpreter, such as JavaScript, so swapping compiled code at runtime is off the table. For these apps a codepusher package is a folder of files: JSON config, feature flags, translations, images, HTML for a WebView, an ML model, or scripts for an interpreter you embed. Each SDK tells you which folder is active. What your app does with those files is up to you.

## How it works

1. You upload a zip to a deployment (for example Staging or Production) with the CLI. Each release says which binary versions it is for, using a semver range like `1.4.0` or `^1.4.0`.
2. The app asks the server for an update. It sends its deployment key, its binary version and the hash of the package it is running.
3. The SDK downloads the zip, checks its SHA-256 hash, unpacks it into its own folder and marks it as pending.
4. On the next launch the pending package becomes active. The app then calls `notifyAppReady()`.
5. If the app starts twice without calling `notifyAppReady()`, the SDK assumes the package broke something. It goes back to the last package that worked, tells the server, and won't install that package again.

Releases can go to a percentage of devices first, be marked mandatory, be disabled, be promoted from one deployment to another, or be rolled back.

## Run the server

With Docker:

```sh
git clone https://github.com/rahmanazhar/codepusher.git
cd codepusher
docker compose up -d
docker compose logs codepusher
```

On first start the server creates an access key and prints it once. Copy it from the logs. If you lose it before you have created anything, run `docker compose down -v` and start again to get a new one.

Without Docker you need Node.js 22.13 or newer:

```sh
cd server
npm ci
npm start
```

Settings are environment variables:

| Variable | Default | What it does |
| --- | --- | --- |
| `PORT` | `3000` | Port to listen on. |
| `CODEPUSHER_DATA_DIR` | `./data` (`/data` in Docker) | Where the database and packages live. Back this folder up. |
| `CODEPUSHER_PUBLIC_URL` | the request's `Host` header | Base URL used in download links. Set it when the server sits behind a proxy. |
| `CODEPUSHER_ACCESS_KEY` | random | Uses this value for the first access key instead of generating one. Handy for automated setups. |
| `CODEPUSHER_MAX_UPLOAD_MB` | `200` | Largest package the server accepts. |

Put the server behind HTTPS (Caddy, nginx, a cloud load balancer) before real devices talk to it. The hash check protects against corrupted downloads. It doesn't protect against someone who can change what your server sends.

## Use the CLI

```sh
cd cli
npm ci
npm link        # puts `codepusher` on your PATH

codepusher login https://updates.example.com --key cpk_...
codepusher app add shop
```

`app add` creates Staging and Production deployments and prints their deployment keys. The keys go into your app.

Releasing:

```sh
# Any folder or file. Flutter and native apps use this.
codepusher release shop ./remote-config -t "^2.1.0" -m "New holiday banner"

# React Native: runs `react-native bundle` and uploads the result.
codepusher release-react shop ios -t 2.1.0 -d Staging
codepusher release-react shop android -t 2.1.0 -d Staging --mandatory
```

Rolling out and fixing mistakes:

```sh
codepusher release shop ./build -t 2.1.0 -r 10          # 10% of devices
codepusher patch shop Staging -r 50                     # raise to 50%
codepusher promote shop Staging Production              # copy the latest Staging release
codepusher rollback shop Production                     # disable it and bring back the one before
codepusher patch shop Production -l v7 --disabled       # stop serving a specific release
codepusher deployment history shop Production           # downloads, installs and rollbacks per release
```

Run `codepusher --help` for every command. In CI, set `CODEPUSHER_SERVER` and `CODEPUSHER_ACCESS_KEY` instead of running `login`, and create a separate key with `codepusher key add ci`.

The CLI zips folders with sorted entries and fixed timestamps. Releasing unchanged files gives the same hash, and the server refuses it as a duplicate.

## Add an SDK to your app

None of the SDKs are on a package registry yet. Each section shows how to use them from a copy of this repository or from its git URL.

### React Native

```sh
npm install /path/to/codepusher/sdk/react-native
```

npm links local packages, and the native code pulls the Android and iOS SDKs from the same checkout, so keep the repository where it is.

Android: add the server and key to `android/app/src/main/res/values/strings.xml`:

```xml
<string name="codepusher_server_url" translatable="false">https://updates.example.com</string>
<string name="codepusher_deployment_key" translatable="false">your-deployment-key</string>
```

Then load the bundle from codepusher in `MainApplication.kt`, inside your `ReactNativeHost`:

```kotlin
override fun getJSBundleFile(): String? =
    CodePusherModule.bundleFile(applicationContext) ?: super.getJSBundleFile()
```

iOS: add `CodePusherServerURL` and `CodePusherDeploymentKey` to `Info.plist`, run `pod install`, and change the `bundleURL()` override in `AppDelegate.swift`:

```swift
import CodePusherReactNative

override func bundleURL() -> URL? {
#if DEBUG
    RCTBundleURLProvider.sharedSettings().jsBundleURL(forBundleRoot: "index")
#else
    CodePusherNative.bundleURL() ?? Bundle.main.url(forResource: "main", withExtension: "jsbundle")
#endif
}
```

In JavaScript, call `sync()` once the app has mounted:

```js
import CodePusher from 'react-native-codepusher';

useEffect(() => {
  CodePusher.sync().catch(console.warn);
}, []);
```

`sync()` confirms the running bundle, checks for an update and downloads it. Normal updates apply on the next launch. Mandatory updates restart the app straight away unless you pass `{ mandatoryInstallMode: 'nextLaunch' }`. If you want your own UI, use `checkForUpdate()`, `download()`, `notifyAppReady()` and `restart()` directly.

### Flutter

The Flutter SDK is plain Dart, so it also works in Dart command line apps.

```yaml
dependencies:
  path_provider: ^2.1.0
  codepusher:
    git:
      url: https://github.com/rahmanazhar/codepusher.git
      path: sdk/flutter
```

```dart
import 'dart:io';
import 'package:codepusher/codepusher.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:path_provider/path_provider.dart';

late final CodePusher updates;

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  updates = CodePusher(
    serverUrl: 'https://updates.example.com',
    deploymentKey: 'your-deployment-key',
    appVersion: '2.1.0', // from package_info_plus, for example
    storageDir: (await getApplicationSupportDirectory()).path,
  );
  final dir = await updates.launch();
  final config = dir == null
      ? await rootBundle.loadString('assets/config.json')
      : await File('${dir.path}/config.json').readAsString();
  runApp(MyApp(config: config));
}
```

Once the app has loaded the package, call `await updates.notifyAppReady()`. Then check for the next update:

```dart
final update = await updates.checkForUpdate();
if (update != null) await updates.download(update);
```

The download becomes active on the next launch. If your app can reload its files while running, call `updates.applyPending()` instead of waiting.

### Android (Kotlin)

Include the library from a checkout in your `settings.gradle.kts`:

```kotlin
includeBuild("../codepusher/sdk/android")
```

```kotlin
// app/build.gradle.kts
dependencies {
    implementation("io.github.rahmanazhar:codepusher:0.1.0")
}
```

```kotlin
val updates = CodePusher(context, "https://updates.example.com", "your-deployment-key")
val dir: File? = updates.launch()   // in Application.onCreate, before reading files

// later, off the main thread
lifecycleScope.launch(Dispatchers.IO) {
    updates.notifyAppReady()
    updates.checkForUpdate()?.let { updates.download(it) }
}
```

`checkForUpdate()` and `download()` block, so keep them off the main thread.

### iOS (Swift)

In Xcode, add a package dependency on `https://github.com/rahmanazhar/codepusher.git` and pick the `CodePusher` library.

```swift
import CodePusher

let updates = CodePusher(serverUrl: "https://updates.example.com", deploymentKey: "your-deployment-key")
let dir = updates.launch()   // at startup, before reading files

Task {
    try updates.notifyAppReady()
    if let update = try await updates.checkForUpdate() {
        try await updates.download(update)
    }
}
```

## Server API

The CLI covers everything, but you can call the API yourself. Management routes need `Authorization: Bearer <access key>`. Device routes only need a deployment key.

| Method | Route | Who calls it |
| --- | --- | --- |
| `GET` | `/v1/update-check?deploymentKey=&appVersion=&packageHash=&clientId=` | devices |
| `GET` | `/v1/packages/:hash` | devices |
| `POST` | `/v1/report` with `{ deploymentKey, label, status }` | devices (`downloaded`, `installed` or `failed`) |
| `GET`, `POST` | `/v1/apps` | you |
| `DELETE` | `/v1/apps/:app` | you |
| `GET`, `POST` | `/v1/apps/:app/deployments` | you |
| `DELETE` | `/v1/apps/:app/deployments/:deployment` | you |
| `GET` | `/v1/apps/:app/deployments/:deployment/releases` | you |
| `POST` | `/v1/apps/:app/deployments/:deployment/releases?appVersion=&description=&mandatory=&rollout=` with the zip as the body | you |
| `PATCH` | `/v1/apps/:app/deployments/:deployment/releases/:label` (or `latest`) | you |
| `POST` | `/v1/apps/:app/deployments/:deployment/promote` with `{ to, label?, rollout? }` | you |
| `POST` | `/v1/apps/:app/deployments/:deployment/rollback` with `{ label? }` | you |
| `GET`, `POST` | `/v1/access-keys` | you |
| `DELETE` | `/v1/access-keys/:name` | you |

Deployment keys ship inside your app, so treat them as public. Anyone who has one can download that deployment's packages and add to its download counts. Access keys are secrets.

## Status

This is an early release. The server, the CLI and the core logic of all three SDKs have automated tests. [CONTRIBUTING.md](CONTRIBUTING.md) shows how to run them. Some parts haven't been through a real app yet:

- The React Native native modules compile against React Native 0.76 on Android. Nobody has tried the iOS module or the restart behaviour on a device yet.
- Every update downloads the whole package. CodePush could send only the files that changed.
- Packages aren't signed. A device trusts whatever your server says the hash is, which is why HTTPS matters.
- There is one set of access keys per server, with no user accounts or per-app permissions.
- Packages are stored on local disk only, with no S3 or other object storage.
- `release-react` uploads a plain JavaScript bundle. It doesn't compile it to Hermes bytecode, so startup is slower than with a bytecode bundle.

If you try it in an app, an issue saying what worked and what didn't helps a lot.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

MIT. See [LICENSE](LICENSE).
