import Foundation
import React

@objc(CodePusherNative)
public class CodePusherNative: NSObject {
    /// Reads CodePusherServerURL and CodePusherDeploymentKey from Info.plist.
    private static let shared: CodePusher? = {
        let info = Bundle.main.infoDictionary ?? [:]
        guard let url = info["CodePusherServerURL"] as? String, let key = info["CodePusherDeploymentKey"] as? String else {
            return nil
        }
        let codePusher = CodePusher(serverUrl: url, deploymentKey: key)
        codePusher.launch()
        return codePusher
    }()

    /// Return this from bundleURL() in AppDelegate. Nil means use the bundle inside the app.
    @objc public static func bundleURL() -> URL? {
        guard let bundle = shared?.currentPackageDir?.appendingPathComponent("main.jsbundle"),
              FileManager.default.fileExists(atPath: bundle.path) else { return nil }
        return bundle
    }

    @objc static func requiresMainQueueSetup() -> Bool { false }

    @objc func checkForUpdate(_ resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
        run(resolve, reject) {
            guard let update = try await Self.core().checkForUpdate() else { return nil }
            return [
                "label": update.label,
                "packageHash": update.packageHash,
                "size": update.size,
                "description": update.description,
                "mandatory": update.mandatory,
                "downloadUrl": update.downloadUrl,
            ]
        }
    }

    @objc func download(_ update: NSDictionary, resolver resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
        run(resolve, reject) {
            let data = try JSONSerialization.data(withJSONObject: update)
            try await Self.core().download(JSONDecoder().decode(Update.self, from: data))
            return nil
        }
    }

    @objc func notifyAppReady(_ resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
        run(resolve, reject) {
            try Self.core().notifyAppReady()
            return nil
        }
    }

    @objc func getCurrentPackage(_ resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
        run(resolve, reject) {
            try Self.core().currentPackage.map { ["label": $0.label, "packageHash": $0.hash] }
        }
    }

    /// React Native asks the app delegate for bundleURL again when it reloads.
    @objc func restart() {
        _ = try? Self.core().applyPending()
        DispatchQueue.main.async { RCTTriggerReloadCommandListeners("codepusher") }
    }

    private static func core() throws -> CodePusher {
        guard let shared else {
            throw NSError(domain: "CodePusher", code: 1, userInfo: [
                NSLocalizedDescriptionKey: "Add CodePusherServerURL and CodePusherDeploymentKey to Info.plist",
            ])
        }
        return shared
    }

    private func run(_ resolve: @escaping RCTPromiseResolveBlock, _ reject: @escaping RCTPromiseRejectBlock, _ work: @escaping () async throws -> Any?) {
        Task {
            do {
                resolve(try await work())
            } catch {
                reject("codepusher", error.localizedDescription, error)
            }
        }
    }
}
