// swift-tools-version:5.9
import PackageDescription

// A window that lists soma's jobs live: a LoomView showing jobs.loom, fed by soma's web WebSocket.
// Loom comes from the checkout on this Mac (card loom-host-surface, pm/soma/tasks in the vault).
let package = Package(
    name: "JobsWindow",
    platforms: [.macOS(.v13)],
    dependencies: [
        .package(name: "Loom", path: "/Users/nickhuang/workspace/Loom"),
    ],
    targets: [
        .executableTarget(
            name: "JobsWindow",
            dependencies: [
                .product(name: "LoomCore", package: "Loom"),
                .product(name: "LoomCompiler", package: "Loom"),
                .product(name: "LoomUI", package: "Loom"),
            ],
            // The tests and the mock are loomc's, not the app's.
            exclude: ["Resources/jobs.test.loom", "Resources/jobs.mock.json"],
            resources: [.copy("Resources/jobs.loom")]
        ),
    ]
)
