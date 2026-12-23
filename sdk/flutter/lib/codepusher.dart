import 'dart:convert';
import 'dart:io';
import 'dart:math';
import 'dart:typed_data';

import 'package:archive/archive.dart';
import 'package:crypto/crypto.dart';

/// An update offered by the server.
class Update {
  Update({
    required this.label,
    required this.packageHash,
    required this.size,
    required this.description,
    required this.mandatory,
    required this.downloadUrl,
  });

  factory Update.fromJson(Map<String, dynamic> json) => Update(
        label: json['label'] as String,
        packageHash: json['packageHash'] as String,
        size: json['size'] as int,
        description: json['description'] as String? ?? '',
        mandatory: json['mandatory'] as bool? ?? false,
        downloadUrl: json['downloadUrl'] as String,
      );

  final String label;
  final String packageHash;
  final int size;
  final String description;
  final bool mandatory;
  final String downloadUrl;
}

/// A package stored on the device.
class Package {
  Package(this.label, this.hash);

  factory Package.fromJson(Map<String, dynamic> json) => Package(json['label'] as String, json['hash'] as String);

  final String label;
  final String hash;

  Map<String, dynamic> toJson() => {'label': label, 'hash': hash};
}

class CodePusherException implements Exception {
  CodePusherException(this.message);

  final String message;

  @override
  String toString() => 'CodePusherException: $message';
}

class _State {
  _State(this.clientId);

  factory _State.fromJson(Map<String, dynamic> json) {
    Package? pkg(String key) => json[key] == null ? null : Package.fromJson(json[key] as Map<String, dynamic>);
    return _State(json['clientId'] as String)
      ..binaryVersion = json['binaryVersion'] as String?
      ..current = pkg('current')
      ..previous = pkg('previous')
      ..pending = pkg('pending')
      ..unconfirmed = json['unconfirmed'] as bool? ?? false
      ..failedHashes = List<String>.from(json['failedHashes'] as List? ?? const []);
  }

  final String clientId;
  String? binaryVersion;
  Package? current;
  // The last package that was confirmed to work, kept so a bad update can be undone.
  Package? previous;
  Package? pending;
  bool unconfirmed = false;
  List<String> failedHashes = [];

  Map<String, dynamic> toJson() => {
        'clientId': clientId,
        'binaryVersion': binaryVersion,
        'current': current?.toJson(),
        'previous': previous?.toJson(),
        'pending': pending?.toJson(),
        'unconfirmed': unconfirmed,
        'failedHashes': failedHashes,
      };
}

/// Downloads and installs packages from a codepusher server.
///
/// Call [launch] once when the app starts, before reading anything from
/// [currentPackageDir]. Call [notifyAppReady] once the app has loaded the
/// package without trouble. If the app starts twice without that call, the
/// package is treated as broken and the previous one comes back.
class CodePusher {
  CodePusher({
    required String serverUrl,
    required this.deploymentKey,
    required this.appVersion,
    required String storageDir,
    HttpClient? httpClient,
  })  : serverUrl = serverUrl.replaceAll(RegExp(r'/+$'), ''),
        _root = Directory('$storageDir/codepusher'),
        _http = httpClient ?? (HttpClient()..connectionTimeout = const Duration(seconds: 15));

  final String serverUrl;
  final String deploymentKey;

  /// The version of the installed binary, like 1.4.0. Releases target it.
  final String appVersion;

  final Directory _root;
  final HttpClient _http;
  _State? _state;

  File get _stateFile => File('${_root.path}/state.json');
  Directory get _packagesDir => Directory('${_root.path}/packages');
  Directory _packageDir(String hash) => Directory('${_packagesDir.path}/$hash');

  _State get _s => _state ?? (throw StateError('Call launch() first'));

  /// Folder holding the files of the active package, or null when the app
  /// should use what shipped inside the binary.
  Directory? get currentPackageDir {
    final current = _s.current;
    return current == null ? null : _packageDir(current.hash);
  }

  Package? get currentPackage => _s.current;

  Future<Directory?> launch() async {
    if (_state != null) return currentPackageDir;
    final state = await _load();
    _state = state;

    // A new binary from the store makes every downloaded package stale.
    if (state.binaryVersion != appVersion) {
      _state = _State(state.clientId)..binaryVersion = appVersion;
    }

    final s = _s;
    if (s.unconfirmed && s.current != null) {
      final bad = s.current!;
      if (!s.failedHashes.contains(bad.hash)) s.failedHashes.add(bad.hash);
      s.current = s.previous;
      s.previous = null;
      s.unconfirmed = false;
      _report(bad.label, 'failed');
    }
    _applyPending();
    await _save();
    await _removeUnusedPackages();
    return currentPackageDir;
  }

  /// Asks the server for an update. Returns null when there is nothing new.
  Future<Update?> checkForUpdate() async {
    final s = _s;
    final uri = Uri.parse('$serverUrl/v1/update-check').replace(queryParameters: {
      'deploymentKey': deploymentKey,
      'appVersion': appVersion,
      'clientId': s.clientId,
      if (s.current != null) 'packageHash': s.current!.hash,
    });
    final json = jsonDecode(utf8.decode(await _get(uri))) as Map<String, dynamic>;

    if (json['runBinaryVersion'] == true) {
      s
        ..current = null
        ..previous = null
        ..pending = null
        ..unconfirmed = false;
      await _save();
      return null;
    }
    if (json['updateAvailable'] != true) return null;
    final update = Update.fromJson(json);
    return s.failedHashes.contains(update.packageHash) ? null : update;
  }

  /// Downloads, checks and unpacks an update. It becomes active on the next
  /// [launch], or right away if you call [applyPending].
  Future<void> download(Update update) async {
    final s = _s;
    final dir = _packageDir(update.packageHash);
    // A package folder only exists after its hash was checked, so it can be reused.
    if (!dir.existsSync()) {
      final bytes = await _get(Uri.parse(update.downloadUrl));
      if (sha256.convert(bytes).toString() != update.packageHash) {
        throw CodePusherException('The downloaded package does not match its hash');
      }
      final tmp = Directory('${dir.path}.tmp');
      if (tmp.existsSync()) tmp.deleteSync(recursive: true);
      _unzip(bytes, tmp);
      tmp.renameSync(dir.path);
    }
    s.pending = Package(update.label, update.packageHash);
    await _save();
    _report(update.label, 'downloaded');
  }

  /// Makes a downloaded update active now instead of on the next launch.
  /// Only useful when the app can reload its content without restarting.
  Future<bool> applyPending() async {
    final applied = _applyPending();
    if (applied) await _save();
    return applied;
  }

  /// Confirms the active package works.
  Future<void> notifyAppReady() async {
    final s = _s;
    if (!s.unconfirmed) return;
    s
      ..unconfirmed = false
      ..previous = null;
    await _save();
    _report(s.current!.label, 'installed');
  }

  bool _applyPending() {
    final s = _s;
    final pending = s.pending;
    if (pending == null) return false;
    s.pending = null;
    if (s.failedHashes.contains(pending.hash)) return false;
    // Only a confirmed package is worth going back to.
    if (!s.unconfirmed) s.previous = s.current;
    s
      ..current = pending
      ..unconfirmed = true;
    return true;
  }

  Future<_State> _load() async {
    if (_stateFile.existsSync()) {
      try {
        return _State.fromJson(jsonDecode(await _stateFile.readAsString()) as Map<String, dynamic>);
      } catch (_) {
        // A corrupt state file means starting over from the binary.
      }
    }
    final random = Random.secure();
    return _State(List.generate(16, (_) => random.nextInt(256).toRadixString(16).padLeft(2, '0')).join());
  }

  Future<void> _save() async {
    await _root.create(recursive: true);
    final tmp = File('${_stateFile.path}.tmp');
    await tmp.writeAsString(jsonEncode(_s.toJson()), flush: true);
    await tmp.rename(_stateFile.path);
  }

  Future<void> _removeUnusedPackages() async {
    if (!_packagesDir.existsSync()) return;
    final keep = {_s.current?.hash, _s.previous?.hash, _s.pending?.hash};
    await for (final entry in _packagesDir.list()) {
      final name = entry.uri.pathSegments.lastWhere((p) => p.isNotEmpty);
      if (!keep.contains(name)) await entry.delete(recursive: true);
    }
  }

  void _unzip(List<int> bytes, Directory into) {
    for (final file in ZipDecoder().decodeBytes(bytes)) {
      final parts = file.name.split(RegExp(r'[/\\]'));
      if (file.name.startsWith('/') || file.name.contains(':') || parts.contains('..')) {
        throw CodePusherException('Package contains an unsafe path: ${file.name}');
      }
      if (!file.isFile) continue;
      File('${into.path}/${parts.join('/')}')
        ..createSync(recursive: true)
        ..writeAsBytesSync(file.content as List<int>);
    }
    into.createSync(recursive: true);
  }

  Future<Uint8List> _get(Uri uri) async {
    final response = await (await _http.getUrl(uri)).close();
    final builder = await response.fold(BytesBuilder(copy: false), (b, chunk) => b..add(chunk));
    if (response.statusCode != 200) {
      throw CodePusherException('Server answered ${response.statusCode} for ${uri.path}');
    }
    return builder.takeBytes();
  }

  // Reports only feed the release metrics, so failures are ignored.
  Future<void> _report(String label, String status) async {
    try {
      final request = await _http.postUrl(Uri.parse('$serverUrl/v1/report'));
      request.headers.contentType = ContentType.json;
      request.write(jsonEncode({'deploymentKey': deploymentKey, 'label': label, 'status': status}));
      await (await request.close()).drain<void>();
    } catch (_) {}
  }
}
