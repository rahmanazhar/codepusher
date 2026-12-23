import 'dart:convert';
import 'dart:io';

import 'package:archive/archive.dart';
import 'package:codepusher/codepusher.dart';
import 'package:crypto/crypto.dart';
import 'package:test/test.dart';

/// Stands in for the codepusher server's device routes.
class FakeServer {
  late HttpServer _server;
  Map<String, dynamic> nextCheck = {'updateAvailable': false};
  Map<String, String> lastQuery = {};
  final reports = <Map<String, dynamic>>[];
  final packages = <String, List<int>>{};

  String get url => 'http://127.0.0.1:${_server.port}';

  Future<void> start() async {
    _server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    _server.listen((req) async {
      final path = req.uri.path;
      if (path == '/v1/update-check') {
        lastQuery = req.uri.queryParameters;
        req.response.write(jsonEncode(nextCheck));
      } else if (path.startsWith('/v1/packages/')) {
        req.response.add(packages[path.split('/').last]!);
      } else if (path == '/v1/report') {
        reports.add(jsonDecode(await utf8.decodeStream(req)) as Map<String, dynamic>);
        req.response.statusCode = 204;
      }
      await req.response.close();
    });
  }

  Future<void> stop() => _server.close(force: true);

  /// Makes the next update check offer a package with these files.
  String offer(String label, Map<String, String> files, {bool mandatory = false, String? fakeHash}) {
    final archive = Archive();
    files.forEach((name, text) {
      final bytes = utf8.encode(text);
      archive.addFile(ArchiveFile(name, bytes.length, bytes));
    });
    final bytes = ZipEncoder().encode(archive);
    final hash = sha256.convert(bytes).toString();
    packages[hash] = bytes;
    nextCheck = {
      'updateAvailable': true,
      'label': label,
      'packageHash': fakeHash ?? hash,
      'size': bytes.length,
      'description': 'notes for $label',
      'mandatory': mandatory,
      'downloadUrl': '$url/v1/packages/$hash',
    };
    return hash;
  }

  Future<void> waitForReports(int count) async {
    for (var i = 0; i < 50 && reports.length < count; i++) {
      await Future<void>.delayed(const Duration(milliseconds: 20));
    }
    expect(reports, hasLength(count));
  }
}

void main() {
  late FakeServer server;
  late Directory storage;

  CodePusher device({String appVersion = '1.0.0'}) => CodePusher(
        serverUrl: '${server.url}/',
        deploymentKey: 'dep-key',
        appVersion: appVersion,
        storageDir: storage.path,
      );

  /// What happens across an app restart: a fresh object reading the same storage.
  Future<CodePusher> restart({String appVersion = '1.0.0'}) async {
    final next = device(appVersion: appVersion);
    await next.launch();
    return next;
  }

  setUp(() async {
    server = FakeServer();
    await server.start();
    storage = await Directory.systemTemp.createTemp('codepusher_test_');
  });

  tearDown(() async {
    await server.stop();
    await storage.delete(recursive: true);
  });

  test('a fresh install runs the binary and keeps a stable client id', () async {
    final first = await restart();
    expect(first.currentPackageDir, isNull);
    expect(await first.checkForUpdate(), isNull);
    final clientId = server.lastQuery['clientId'];
    expect(clientId, hasLength(32));
    expect(server.lastQuery.containsKey('packageHash'), isFalse);
    expect(server.lastQuery['deploymentKey'], 'dep-key');
    expect(server.lastQuery['appVersion'], '1.0.0');

    await (await restart()).checkForUpdate();
    expect(server.lastQuery['clientId'], clientId);
  });

  test('an update downloads now and becomes active on the next launch', () async {
    final app = await restart();
    final hash = server.offer('v1', {'config/flags.json': '{"newCheckout":true}'}, mandatory: true);

    final update = (await app.checkForUpdate())!;
    expect(update.label, 'v1');
    expect(update.mandatory, isTrue);
    expect(update.description, 'notes for v1');
    await app.download(update);
    expect(app.currentPackageDir, isNull);

    final next = await restart();
    expect(next.currentPackage!.label, 'v1');
    expect(File('${next.currentPackageDir!.path}/config/flags.json').readAsStringSync(), '{"newCheckout":true}');
    await next.notifyAppReady();
    await server.waitForReports(2);
    expect(server.reports.map((r) => r['status']), ['downloaded', 'installed']);
    expect(server.reports.last, {'deploymentKey': 'dep-key', 'label': 'v1', 'status': 'installed'});

    server.nextCheck = {'updateAvailable': false};
    final third = await restart();
    await third.checkForUpdate();
    expect(server.lastQuery['packageHash'], hash);
    expect(third.currentPackage!.label, 'v1');
  });

  test('a package that never confirms is rolled back and not offered again', () async {
    final app = await restart();
    final hash = server.offer('v1', {'a.txt': 'one'});
    await app.download((await app.checkForUpdate())!);

    expect((await restart()).currentPackage!.label, 'v1');
    // Started again without notifyAppReady, as if the app crashed.
    final recovered = await restart();
    expect(recovered.currentPackageDir, isNull);
    await server.waitForReports(2);
    expect(server.reports.last['status'], 'failed');
    expect(Directory('${storage.path}/codepusher/packages/$hash').existsSync(), isFalse);

    expect(await recovered.checkForUpdate(), isNull);
  });

  test('a failed update goes back to the last confirmed package', () async {
    var app = await restart();
    server.offer('v1', {'a.txt': 'one'});
    await app.download((await app.checkForUpdate())!);
    app = await restart();
    await app.notifyAppReady();

    server.offer('v2', {'a.txt': 'two'});
    await app.download((await app.checkForUpdate())!);
    expect((await restart()).currentPackage!.label, 'v2');

    final recovered = await restart();
    expect(recovered.currentPackage!.label, 'v1');
    expect(File('${recovered.currentPackageDir!.path}/a.txt').readAsStringSync(), 'one');
  });

  test('applyPending switches without a restart', () async {
    final app = await restart();
    server.offer('v1', {'a.txt': 'one'});
    await app.download((await app.checkForUpdate())!);
    expect(await app.applyPending(), isTrue);
    expect(app.currentPackage!.label, 'v1');
    expect(await app.applyPending(), isFalse);
  });

  test('runBinaryVersion drops the installed package', () async {
    var app = await restart();
    server.offer('v1', {'a.txt': 'one'});
    await app.download((await app.checkForUpdate())!);
    app = await restart();
    await app.notifyAppReady();

    server.nextCheck = {'updateAvailable': false, 'runBinaryVersion': true};
    expect(await app.checkForUpdate(), isNull);
    expect(app.currentPackageDir, isNull);
    expect((await restart()).currentPackageDir, isNull);
  });

  test('a new binary version clears old packages', () async {
    var app = await restart();
    server.offer('v1', {'a.txt': 'one'});
    await app.download((await app.checkForUpdate())!);
    app = await restart();
    await app.notifyAppReady();

    final upgraded = await restart(appVersion: '1.1.0');
    expect(upgraded.currentPackageDir, isNull);
    expect(Directory('${storage.path}/codepusher/packages').listSync(), isEmpty);
  });

  test('a package with the wrong hash is refused', () async {
    final app = await restart();
    server.offer('v1', {'a.txt': 'one'}, fakeHash: 'f' * 64);
    final update = (await app.checkForUpdate())!;
    await expectLater(app.download(update), throwsA(isA<CodePusherException>()));
    expect(await app.applyPending(), isFalse);
  });

  test('a package that writes outside its folder is refused', () async {
    final app = await restart();
    server.offer('v1', {'../escape.txt': 'bad'});
    await expectLater(app.download((await app.checkForUpdate())!), throwsA(isA<CodePusherException>()));
    expect(File('${storage.path}/codepusher/packages/escape.txt').existsSync(), isFalse);
  });

  test('methods other than launch need launch first', () {
    expect(() => device().currentPackageDir, throwsStateError);
  });
}
