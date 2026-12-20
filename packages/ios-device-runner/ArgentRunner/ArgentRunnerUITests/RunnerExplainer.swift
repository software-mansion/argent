import UIKit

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
        window.rootViewController = RunnerExplainerViewController()
        window.makeKeyAndVisible()
        self.window = window
    }
}

private final class RunnerExplainerViewController: UIViewController {
    private static let docsURL = URL(string: "https://docs.swmansion.com/argent/docs/features/physical-devices")!

    private static var usesRoundedShapes: Bool {
        if #available(iOS 26, *) { return true }
        return false
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemGroupedBackground

        let content = UIStackView(arrangedSubviews: [header(), rows()])
        content.axis = .vertical
        content.spacing = 32

        let scrollView = UIScrollView()
        scrollView.addSubview(content)

        let button = docsButton()
        view.addSubview(scrollView)
        view.addSubview(button)

        [content, scrollView, button].forEach { $0.translatesAutoresizingMaskIntoConstraints = false }

        let column = UILayoutGuide()
        view.addLayoutGuide(column)
        let safeArea = view.safeAreaLayoutGuide
        let fullWidth = column.widthAnchor.constraint(equalTo: safeArea.widthAnchor, constant: -40)
        fullWidth.priority = .defaultHigh

        NSLayoutConstraint.activate([
            column.centerXAnchor.constraint(equalTo: safeArea.centerXAnchor),
            column.widthAnchor.constraint(lessThanOrEqualToConstant: 500),
            column.widthAnchor.constraint(lessThanOrEqualTo: safeArea.widthAnchor, constant: -40),
            fullWidth,

            scrollView.topAnchor.constraint(equalTo: safeArea.topAnchor),
            scrollView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            scrollView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            scrollView.bottomAnchor.constraint(equalTo: button.topAnchor, constant: -16),

            content.topAnchor.constraint(equalTo: scrollView.contentLayoutGuide.topAnchor, constant: 48),
            content.bottomAnchor.constraint(equalTo: scrollView.contentLayoutGuide.bottomAnchor, constant: -16),
            content.leadingAnchor.constraint(equalTo: column.leadingAnchor),
            content.trailingAnchor.constraint(equalTo: column.trailingAnchor),

            button.leadingAnchor.constraint(equalTo: column.leadingAnchor),
            button.trailingAnchor.constraint(equalTo: column.trailingAnchor),
            button.bottomAnchor.constraint(equalTo: safeArea.bottomAnchor, constant: -16),
        ])
    }

    private func header() -> UIView {
        let icon = UIImageView(image: UIImage(named: "RunnerIcon", in: Bundle(for: Self.self), compatibleWith: nil))
        icon.layer.cornerRadius = 14
        icon.layer.cornerCurve = .continuous
        icon.clipsToBounds = true
        NSLayoutConstraint.activate([
            icon.widthAnchor.constraint(equalToConstant: 64),
            icon.heightAnchor.constraint(equalToConstant: 64),
        ])

        let title = label("Argent Runner", style: .largeTitle)
        title.font = UIFontMetrics(forTextStyle: .largeTitle).scaledFont(for: .systemFont(ofSize: 34, weight: .bold))
        let subtitle = label("Lets an AI agent test apps on this iPhone.", style: .body)
        subtitle.textColor = .secondaryLabel

        let stack = UIStackView(arrangedSubviews: [icon, title, subtitle])
        stack.axis = .vertical
        stack.alignment = .center
        stack.spacing = 8
        stack.setCustomSpacing(16, after: icon)
        [title, subtitle].forEach { $0.textAlignment = .center }
        return stack
    }

    private func rows() -> UIView {
        let items: [(symbol: String, tint: UIColor, text: String)] = [
            ("arrow.triangle.2.circlepath", .systemBlue, "Runs while Argent controls this iPhone"),
            ("checkmark", .systemGreen, "Nothing to do here"),
            ("trash", .systemGray, "Safe to delete. Argent reinstalls it when needed"),
        ]

        let list = UIStackView()
        list.axis = .vertical
        list.backgroundColor = .secondarySystemGroupedBackground
        list.layer.cornerRadius = Self.usesRoundedShapes ? 26 : 10
        list.layer.cornerCurve = .continuous

        for (index, item) in items.enumerated() {
            if index > 0 { list.addArrangedSubview(separator()) }
            list.addArrangedSubview(row(symbol: item.symbol, tint: item.tint, text: item.text))
        }
        return list
    }

    private func row(symbol: String, tint: UIColor, text: String) -> UIView {
        let glyph = UIImageView(
            image: UIImage(
                systemName: symbol,
                withConfiguration: UIImage.SymbolConfiguration(pointSize: 15, weight: .semibold)
            )
        )
        glyph.tintColor = .white
        glyph.contentMode = .center

        let badge = UIView()
        badge.backgroundColor = tint
        badge.layer.cornerRadius = 7
        badge.layer.cornerCurve = .continuous
        badge.addSubview(glyph)
        glyph.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            badge.widthAnchor.constraint(equalToConstant: 30),
            badge.heightAnchor.constraint(equalToConstant: 30),
            glyph.centerXAnchor.constraint(equalTo: badge.centerXAnchor),
            glyph.centerYAnchor.constraint(equalTo: badge.centerYAnchor),
        ])

        let stack = UIStackView(arrangedSubviews: [badge, label(text, style: .body)])
        stack.alignment = .center
        stack.spacing = 14
        stack.isLayoutMarginsRelativeArrangement = true
        stack.directionalLayoutMargins = NSDirectionalEdgeInsets(top: 12, leading: 16, bottom: 12, trailing: 16)
        return stack
    }

    private func separator() -> UIView {
        let line = UIView()
        line.backgroundColor = .separator
        line.heightAnchor.constraint(equalToConstant: 1 / UIScreen.main.scale).isActive = true

        let container = UIView()
        container.addSubview(line)
        line.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            line.topAnchor.constraint(equalTo: container.topAnchor),
            line.bottomAnchor.constraint(equalTo: container.bottomAnchor),
            line.leadingAnchor.constraint(equalTo: container.leadingAnchor, constant: 60),
            line.trailingAnchor.constraint(equalTo: container.trailingAnchor),
        ])
        return container
    }

    private func docsButton() -> UIButton {
        var configuration = UIButton.Configuration.filled()
        configuration.title = "Open Argent docs"
        configuration.buttonSize = .large
        configuration.cornerStyle = Self.usesRoundedShapes ? .capsule : .large
        configuration.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { attributes in
            var attributes = attributes
            attributes.font = .preferredFont(forTextStyle: .headline)
            return attributes
        }

        return UIButton(
            configuration: configuration,
            primaryAction: UIAction { _ in UIApplication.shared.open(Self.docsURL) }
        )
    }

    private func label(_ text: String, style: UIFont.TextStyle) -> UILabel {
        let label = UILabel()
        label.text = text
        label.font = .preferredFont(forTextStyle: style)
        label.numberOfLines = 0
        label.adjustsFontForContentSizeCategory = true
        return label
    }
}
