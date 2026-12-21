import SwiftUI

/// The screen the runner app shows when it is in front, for example when
/// someone opens Argent Runner from the home screen. Without it the app,
/// Xcode's own XCTest runner, has no window and stays black.
enum RunnerExplainer {
    private static var window: UIWindow?

    @MainActor
    static func show() {
        guard window == nil,
            let scene = UIApplication.shared.connectedScenes
                .compactMap({ $0 as? UIWindowScene }).first
        else { return }

        let window = UIWindow(windowScene: scene)
        window.rootViewController = UIHostingController(rootView: RunnerExplainerView())
        window.makeKeyAndVisible()
        self.window = window
    }
}

private struct RunnerExplainerView: View {
    private static let docsURL = URL(string: "https://docs.swmansion.com/argent/docs/features/physical-devices")!

    var body: some View {
        List {
            Section {
                row("arrow.triangle.2.circlepath", .blue, "Runs while Argent controls this iPhone")
                row("checkmark", .green, "Nothing to do here")
                row("trash", .gray, "Safe to delete. Argent reinstalls it when needed")
            } header: {
                header
            }
        }
        .safeAreaInset(edge: .bottom) {
            Link(destination: Self.docsURL) {
                Text("Open Argent docs").font(.headline).frame(maxWidth: .infinity)
            }
            .buttonStyle(.borderedProminent)
            .controlSize(.large)
            .padding()
            .background(Color(.systemGroupedBackground))
        }
    }

    private var header: some View {
        VStack(spacing: 8) {
            Image("RunnerIcon", bundle: Bundle(for: ArgentRunnerSession.self))
                .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
            Text("Argent Runner").font(.largeTitle.bold()).foregroundColor(.primary)
            Text("Lets an AI agent test apps on this iPhone.").font(.body).foregroundColor(.secondary)
        }
        .multilineTextAlignment(.center)
        .textCase(nil)
        .frame(maxWidth: .infinity)
        .padding(.vertical, 24)
    }

    private func row(_ symbol: String, _ tint: Color, _ text: String) -> some View {
        Label {
            Text(text)
        } icon: {
            Image(systemName: symbol)
                .font(.system(size: 15, weight: .semibold))
                .foregroundColor(.white)
                .frame(width: 30, height: 30)
                .background(tint, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
        }
    }
}
