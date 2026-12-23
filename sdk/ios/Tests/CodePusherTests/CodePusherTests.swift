import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
#if canImport(CryptoKit)
import CryptoKit
#else
import Crypto
#endif
import XCTest
import ZIPFoundation
@testable import CodePusher

/// Stands in for the codepusher server's device routes.
final class FakeServer: URLProtocol {
    static let lock = NSLock()
    static var nextCheck: [String: Any] = ["updateAvailable": false]
    static var lastQuery: [String: String] = [:]
    static var reports: [[String: Any]] = []
    static var packages: [String: Data] = [:]

    static func reset() {
        lock.lock(); defer { lock.unlock() }
        nextCheck = ["updateAvailable": false]
        lastQuery = [:]
        reports = []
        packages = [:]
    }

    static func sync<T>(_ body: () -> T) -> T {
        lock.lock(); defer { lock.unlock() }
        return body()
    }

    /// Makes the next update check offer a package with these files.
    @discardableResult
    static func offer(_ label: String, _ files: [String: String], mandatory: Bool = false, fakeHash: String? = nil) throws -> String {
        let file = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".zip")
        defer { try? FileManager.default.removeItem(at: file) }
        let archive = try Archive(url: file, accessMode: .create)
        for (name, text) in files.sorted(by: { $0.key < $1.key }) {
            let data = Data(text.utf8)
            try archive.addEntry(with: name, type: .file, uncompressedSize: Int64(data.count)) { position, size in
                data.subdata(in: Int(position)..<Int(position) + size)
            }
        }
        let bytes = try Data(contentsOf: file)
        let hash = SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
        sync {
            packages[hash] = bytes
            nextCheck = [
                "updateAvailable": true,
                "label": label,
                "packageHash": fakeHash ?? hash,
                "size": bytes.count,
                "description": "notes for \(label)",
                "mandatory": mandatory,
                "downloadUrl": "http://fake.test/v1/packages/\(hash)",
            ]
        }
        return hash
    }

    static func waitForReports(_ count: Int) {
        for _ in 0..<100 where sync({ reports.count }) < count { Thread.sleep(forTimeInterval: 0.02) }
        XCTAssertEqual(sync { reports.count }, count)
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}

    override func startLoading() {
        let url = request.url!
        var status = 200
        var body = Data()
        switch url.path {
        case "/v1/update-check":
            let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
            Self.sync {
                Self.lastQuery = Dictionary(uniqueKeysWithValues: items.map { ($0.name, $0.value ?? "") })
                body = try! JSONSerialization.data(withJSONObject: Self.nextCheck)
            }
        case "/v1/report":
            let data = request.httpBody ?? Self.read(request.httpBodyStream)
            let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
            Self.sync { Self.reports.append(json) }
            status = 204
        default:
            body = Self.sync { Self.packages[url.lastPathComponent] } ?? Data()
        }
        let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: nil)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: body)
        client?.urlProtocolDidFinishLoading(self)
    }

    private static func read(_ stream: InputStream?) -> Data {
        guard let stream else { return Data() }
        stream.open()
        defer { stream.close() }
        var data = Data()
        var buffer = [UInt8](repeating: 0, count: 4096)
        while stream.hasBytesAvailable {
            let n = stream.read(&buffer, maxLength: buffer.count)
            if n <= 0 { break }
            data.append(buffer, count: n)
        }
        return data
    }
}

final class CodePusherTests: XCTestCase {
    var storage: URL!
    var session: URLSession!

    override func setUp() {
        FakeServer.reset()
        storage = FileManager.default.temporaryDirectory.appendingPathComponent("codepusher-\(UUID().uuidString)")
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [FakeServer.self]
        session = URLSession(configuration: config)
    }

    override func tearDown() {
        try? FileManager.default.removeItem(at: storage)
    }

    /// What happens across an app restart: a fresh object reading the same storage.
    func restart(appVersion: String = "1.0.0") -> CodePusher {
        let app = CodePusher(serverUrl: "http://fake.test/", deploymentKey: "dep-key", appVersion: appVersion, storageDir: storage, session: session)
        app.launch()
        return app
    }

    func installAndConfirm(_ app: CodePusher, _ label: String, _ files: [String: String]) async throws -> CodePusher {
        try FakeServer.offer(label, files)
        let update = try await app.checkForUpdate()
        try await app.download(XCTUnwrap(update))
        let next = restart()
        try next.notifyAppReady()
        return next
    }

    func testFreshInstallRunsTheBinaryAndKeepsAStableClientId() async throws {
        let app = restart()
        XCTAssertNil(app.currentPackageDir)
        let update = try await app.checkForUpdate()
        XCTAssertNil(update)
        let query = FakeServer.sync { FakeServer.lastQuery }
        XCTAssertEqual(query["clientId"]?.count, 32)
        XCTAssertEqual(query["deploymentKey"], "dep-key")
        XCTAssertEqual(query["appVersion"], "1.0.0")
        XCTAssertNil(query["packageHash"])

        _ = try await restart().checkForUpdate()
        XCTAssertEqual(FakeServer.sync { FakeServer.lastQuery["clientId"] }, query["clientId"])
    }

    func testUpdateDownloadsNowAndActivatesOnNextLaunch() async throws {
        let app = restart()
        let hash = try FakeServer.offer("v1", ["config/flags.json": #"{"newCheckout":true}"#], mandatory: true)
        let update = try await app.checkForUpdate()
        XCTAssertEqual(update?.label, "v1")
        XCTAssertEqual(update?.mandatory, true)
        XCTAssertEqual(update?.description, "notes for v1")
        try await app.download(XCTUnwrap(update))
        XCTAssertNil(app.currentPackageDir)

        let next = restart()
        XCTAssertEqual(next.currentPackage?.label, "v1")
        let flags = try String(contentsOf: XCTUnwrap(next.currentPackageDir).appendingPathComponent("config/flags.json"), encoding: .utf8)
        XCTAssertEqual(flags, #"{"newCheckout":true}"#)
        try next.notifyAppReady()
        FakeServer.waitForReports(2)
        let statuses = FakeServer.sync { FakeServer.reports.compactMap { $0["status"] as? String } }
        XCTAssertEqual(Set(statuses), ["downloaded", "installed"])

        FakeServer.sync { FakeServer.nextCheck = ["updateAvailable": false] }
        let third = restart()
        _ = try await third.checkForUpdate()
        XCTAssertEqual(FakeServer.sync { FakeServer.lastQuery["packageHash"] }, hash)
        XCTAssertEqual(third.currentPackage?.label, "v1")
    }

    func testUnconfirmedPackageIsRolledBackAndNotOfferedAgain() async throws {
        let app = restart()
        let hash = try FakeServer.offer("v1", ["a.txt": "one"])
        let update = try await app.checkForUpdate()
        try await app.download(XCTUnwrap(update))
        XCTAssertEqual(restart().currentPackage?.label, "v1")

        // Started again without notifyAppReady, as if the app crashed.
        let recovered = restart()
        XCTAssertNil(recovered.currentPackageDir)
        FakeServer.waitForReports(2)
        XCTAssertTrue(FakeServer.sync { FakeServer.reports.contains { $0["status"] as? String == "failed" } })
        XCTAssertFalse(FileManager.default.fileExists(atPath: storage.appendingPathComponent("codepusher/packages/\(hash)").path))
        let again = try await recovered.checkForUpdate()
        XCTAssertNil(again)
    }

    func testFailedUpdateGoesBackToLastConfirmedPackage() async throws {
        let app = try await installAndConfirm(restart(), "v1", ["a.txt": "one"])
        try FakeServer.offer("v2", ["a.txt": "two"])
        let update = try await app.checkForUpdate()
        try await app.download(XCTUnwrap(update))
        XCTAssertEqual(restart().currentPackage?.label, "v2")

        let recovered = restart()
        XCTAssertEqual(recovered.currentPackage?.label, "v1")
        let text = try String(contentsOf: XCTUnwrap(recovered.currentPackageDir).appendingPathComponent("a.txt"), encoding: .utf8)
        XCTAssertEqual(text, "one")
    }

    func testApplyPendingSwitchesWithoutRestart() async throws {
        let app = restart()
        try FakeServer.offer("v1", ["a.txt": "one"])
        let update = try await app.checkForUpdate()
        try await app.download(XCTUnwrap(update))
        XCTAssertTrue(try app.applyPending())
        XCTAssertEqual(app.currentPackage?.label, "v1")
        XCTAssertFalse(try app.applyPending())
    }

    func testRunBinaryVersionDropsTheInstalledPackage() async throws {
        let app = try await installAndConfirm(restart(), "v1", ["a.txt": "one"])
        FakeServer.sync { FakeServer.nextCheck = ["updateAvailable": false, "runBinaryVersion": true] }
        let update = try await app.checkForUpdate()
        XCTAssertNil(update)
        XCTAssertNil(app.currentPackageDir)
        XCTAssertNil(restart().currentPackageDir)
    }

    func testNewBinaryVersionClearsOldPackages() async throws {
        _ = try await installAndConfirm(restart(), "v1", ["a.txt": "one"])
        let upgraded = restart(appVersion: "1.1.0")
        XCTAssertNil(upgraded.currentPackageDir)
        let left = try FileManager.default.contentsOfDirectory(atPath: storage.appendingPathComponent("codepusher/packages").path)
        XCTAssertEqual(left, [])
    }

    func testPackageWithWrongHashIsRefused() async throws {
        let app = restart()
        try FakeServer.offer("v1", ["a.txt": "one"], fakeHash: String(repeating: "f", count: 64))
        let update = try await app.checkForUpdate()
        do {
            try await app.download(XCTUnwrap(update))
            XCTFail("download should have failed")
        } catch CodePusherError.hashMismatch {}
        XCTAssertFalse(try app.applyPending())
    }

    func testPackageThatWritesOutsideItsFolderIsRefused() async throws {
        let app = restart()
        try FakeServer.offer("v1", ["../escape.txt": "bad"])
        let update = try await app.checkForUpdate()
        do {
            try await app.download(XCTUnwrap(update))
            XCTFail("download should have failed")
        } catch CodePusherError.unsafePath {}
        XCTAssertFalse(FileManager.default.fileExists(atPath: storage.appendingPathComponent("codepusher/packages/escape.txt").path))
    }

    func testEverythingNeedsLaunchFirst() async {
        let app = CodePusher(serverUrl: "http://fake.test", deploymentKey: "dep-key", appVersion: "1.0.0", storageDir: storage, session: session)
        do {
            _ = try await app.checkForUpdate()
            XCTFail("checkForUpdate should need launch()")
        } catch CodePusherError.notLaunched {
        } catch {
            XCTFail("unexpected error \(error)")
        }
    }
}
