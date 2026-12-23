// swift-tools-version:5.9
import PackageDescription

// Lives at the repository root so apps can add the iOS SDK straight from the git URL.
let package = Package(
    name: "CodePusher",
    platforms: [.iOS(.v13), .macOS(.v10_15)],
    products: [
        .library(name: "CodePusher", targets: ["CodePusher"]),
    ],
    dependencies: [
        .package(url: "https://github.com/weichsel/ZIPFoundation.git", from: "0.9.19"),
        // Apple platforms use CryptoKit. This only gets linked on Linux, where the tests run in CI.
        .package(url: "https://github.com/apple/swift-crypto.git", "3.0.0"..<"4.0.0"),
    ],
    targets: [
        .target(
            name: "CodePusher",
            dependencies: [
                "ZIPFoundation",
                .product(name: "Crypto", package: "swift-crypto", condition: .when(platforms: [.linux])),
            ],
            path: "sdk/ios/Sources/CodePusher"
        ),
        .testTarget(
            name: "CodePusherTests",
            dependencies: ["CodePusher", "ZIPFoundation"],
            path: "sdk/ios/Tests/CodePusherTests"
        ),
    ]
)
