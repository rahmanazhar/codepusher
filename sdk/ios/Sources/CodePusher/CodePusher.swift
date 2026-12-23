import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
#if canImport(CryptoKit)
import CryptoKit
#else
import Crypto
#endif
import ZIPFoundation

/// An update offered by the server.
public struct Update: Codable, Equatable {
    public let label: String
    public let packageHash: String
    public let size: Int
    public let description: String
    public let mandatory: Bool
    public let downloadUrl: String
}

/// A package stored on the device.
public struct Package: Codable, Equatable {
    public let label: String
    public let hash: String
}

public enum CodePusherError: Error {
    case notLaunched
    case server(status: Int, path: String)
    case badResponse
    case hashMismatch
    case unsafePath(String)
}

/// Downloads and installs packages from a codepusher server.
///
/// Call `launch()` once when the app starts, before reading anything from
/// `currentPackageDir`. Call `notifyAppReady()` once the app has loaded the
/// package without trouble. If the app starts twice without that call, the
/// package is treated as broken and the previous one comes back.
public final class CodePusher: @unchecked Sendable {
    public let serverUrl: String
    public let deploymentKey: String
    /// The version of the installed binary, like 1.4.0. Releases target it.
    public let appVersion: String

    private let root: URL
    private let packagesDir: URL
    private let stateFile: URL
    private let session: URLSession
    private let lock = NSLock()
    private var state: State?
    private let fm = FileManager.default

    public init(serverUrl: String, deploymentKey: String, appVersion: String, storageDir: URL, session: URLSession = .shared) {
        var trimmed = serverUrl
        while trimmed.hasSuffix("/") { trimmed.removeLast() }
        self.serverUrl = trimmed
        self.deploymentKey = deploymentKey
        self.appVersion = appVersion
        self.session = session
        root = storageDir.appendingPathComponent("codepusher")
        packagesDir = root.appendingPathComponent("packages")
        stateFile = root.appendingPathComponent("state.json")
    }

    /// Uses the app's CFBundleShortVersionString and its Application Support folder.
    public convenience init(serverUrl: String, deploymentKey: String) {
        let version = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "0.0.0"
        let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        self.init(serverUrl: serverUrl, deploymentKey: deploymentKey, appVersion: version, storageDir: support)
    }

    /// Folder holding the active package, or nil when the app should use what shipped in the binary.
    public var currentPackageDir: URL? {
        locked { state?.current.map { packagesDir.appendingPathComponent($0.hash) } }
    }

    public var currentPackage: Package? {
        locked { state?.current }
    }

    @discardableResult
    public func launch() -> URL? {
        locked {
            if state == nil {
                var s = load()
                // A new binary from the store makes every downloaded package stale.
                if s.binaryVersion != appVersion { s = State(clientId: s.clientId, binaryVersion: appVersion) }
                if s.unconfirmed, let bad = s.current {
                    if !s.failedHashes.contains(bad.hash) { s.failedHashes.append(bad.hash) }
                    s.current = s.previous
                    s.previous = nil
                    s.unconfirmed = false
                    report(label: bad.label, status: "failed")
                }
                state = s
                _ = applyPendingLocked()
                try? save()
                let keep = Set([state?.current?.hash, state?.previous?.hash, state?.pending?.hash].compactMap { $0 })
                for name in (try? fm.contentsOfDirectory(atPath: packagesDir.path)) ?? [] where !keep.contains(name) {
                    try? fm.removeItem(at: packagesDir.appendingPathComponent(name))
                }
            }
            return state?.current.map { packagesDir.appendingPathComponent($0.hash) }
        }
    }

    /// Asks the server for an update. Returns nil when there is nothing new.
    public func checkForUpdate() async throws -> Update? {
        let s = try locked { try requireState() }
        guard var components = URLComponents(string: "\(serverUrl)/v1/update-check") else { throw CodePusherError.badResponse }
        components.queryItems = [
            URLQueryItem(name: "deploymentKey", value: deploymentKey),
            URLQueryItem(name: "appVersion", value: appVersion),
            URLQueryItem(name: "clientId", value: s.clientId),
        ] + (s.current.map { [URLQueryItem(name: "packageHash", value: $0.hash)] } ?? [])
        // URLComponents leaves "+" alone, and servers read it as a space.
        let query = components.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        components.percentEncodedQuery = query
        guard let url = components.url else { throw CodePusherError.badResponse }

        let data = try await send(URLRequest(url: url))
        guard let json = try JSONSerialization.jsonObject(with: data) as? [String: Any] else { throw CodePusherError.badResponse }
        if json["runBinaryVersion"] as? Bool == true {
            try locked {
                state?.current = nil
                state?.previous = nil
                state?.pending = nil
                state?.unconfirmed = false
                try save()
            }
            return nil
        }
        guard json["updateAvailable"] as? Bool == true else { return nil }
        let update = try JSONDecoder().decode(Update.self, from: data)
        return s.failedHashes.contains(update.packageHash) ? nil : update
    }

    /// Downloads, checks and unpacks an update. It becomes active on the next
    /// `launch()`, or right away if you call `applyPending()`.
    public func download(_ update: Update) async throws {
        _ = try locked { try requireState() }
        let dir = packagesDir.appendingPathComponent(update.packageHash)
        // A package folder only exists after its hash was checked, so it can be reused.
        if !fm.fileExists(atPath: dir.path) {
            guard let url = URL(string: update.downloadUrl) else { throw CodePusherError.badResponse }
            let data = try await send(URLRequest(url: url))
            let digest = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
            guard digest == update.packageHash else { throw CodePusherError.hashMismatch }

            try fm.createDirectory(at: packagesDir, withIntermediateDirectories: true)
            let zip = packagesDir.appendingPathComponent("\(update.packageHash).zip.tmp")
            let unpacked = packagesDir.appendingPathComponent("\(update.packageHash).tmp")
            defer {
                try? fm.removeItem(at: zip)
                try? fm.removeItem(at: unpacked)
            }
            try data.write(to: zip)
            try? fm.removeItem(at: unpacked)
            try unzip(zip, to: unpacked)
            try fm.moveItem(at: unpacked, to: dir)
        }
        try locked {
            state?.pending = Package(label: update.label, hash: update.packageHash)
            try save()
        }
        report(label: update.label, status: "downloaded")
    }

    /// Makes a downloaded update active now instead of on the next launch.
    /// Only useful when the app can reload its content without restarting.
    @discardableResult
    public func applyPending() throws -> Bool {
        try locked {
            _ = try requireState()
            let applied = applyPendingLocked()
            if applied { try save() }
            return applied
        }
    }

    /// Confirms the active package works.
    public func notifyAppReady() throws {
        let label: String? = try locked {
            let s = try requireState()
            guard s.unconfirmed else { return nil }
            state?.unconfirmed = false
            state?.previous = nil
            try save()
            return s.current?.label
        }
        if let label { report(label: label, status: "installed") }
    }

    // MARK: - Internals

    private struct State: Codable {
        var clientId: String
        var binaryVersion: String?
        var current: Package?
        // The last package that was confirmed to work, kept so a bad update can be undone.
        var previous: Package?
        var pending: Package?
        var unconfirmed = false
        var failedHashes: [String] = []
    }

    private func locked<T>(_ body: () throws -> T) rethrows -> T {
        lock.lock()
        defer { lock.unlock() }
        return try body()
    }

    private func requireState() throws -> State {
        guard let state else { throw CodePusherError.notLaunched }
        return state
    }

    private func applyPendingLocked() -> Bool {
        guard var s = state, let pending = s.pending else { return false }
        s.pending = nil
        defer { state = s }
        if s.failedHashes.contains(pending.hash) { return false }
        // Only a confirmed package is worth going back to.
        if !s.unconfirmed { s.previous = s.current }
        s.current = pending
        s.unconfirmed = true
        return true
    }

    private func load() -> State {
        if let data = try? Data(contentsOf: stateFile), let saved = try? JSONDecoder().decode(State.self, from: data) {
            return saved
        }
        // No state yet, or a corrupt file: start over from the binary.
        var bytes = [UInt8](repeating: 0, count: 16)
        for i in bytes.indices { bytes[i] = UInt8.random(in: 0...255) }
        return State(clientId: bytes.map { String(format: "%02x", $0) }.joined())
    }

    private func save() throws {
        try fm.createDirectory(at: root, withIntermediateDirectories: true)
        try JSONEncoder().encode(try requireState()).write(to: stateFile, options: .atomic)
    }

    private func unzip(_ zip: URL, to destination: URL) throws {
        let archive = try Archive(url: zip, accessMode: .read)
        try fm.createDirectory(at: destination, withIntermediateDirectories: true)
        for entry in archive {
            let parts = entry.path.split(whereSeparator: { $0 == "/" || $0 == "\\" })
            if entry.path.hasPrefix("/") || entry.path.contains(":") || parts.contains("..") {
                throw CodePusherError.unsafePath(entry.path)
            }
            _ = try archive.extract(entry, to: destination.appendingPathComponent(parts.joined(separator: "/")))
        }
    }

    private func send(_ request: URLRequest) async throws -> Data {
        try await withCheckedThrowingContinuation { continuation in
            session.dataTask(with: request) { data, response, error in
                if let error { return continuation.resume(throwing: error) }
                let status = (response as? HTTPURLResponse)?.statusCode ?? 0
                guard (200..<300).contains(status) else {
                    return continuation.resume(throwing: CodePusherError.server(status: status, path: request.url?.path ?? ""))
                }
                continuation.resume(returning: data ?? Data())
            }.resume()
        }
    }

    // Reports only feed the release metrics, so failures are ignored.
    private func report(label: String, status: String) {
        guard let url = URL(string: "\(serverUrl)/v1/report") else { return }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try? JSONSerialization.data(withJSONObject: ["deploymentKey": deploymentKey, "label": label, "status": status])
        session.dataTask(with: request) { _, _, _ in }.resume()
    }
}
