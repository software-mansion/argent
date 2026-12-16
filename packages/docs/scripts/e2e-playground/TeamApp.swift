import UIKit

final class Person {
  let name: String
  let role: String
  var favorite = false

  init(_ name: String, _ role: String) {
    self.name = name
    self.role = role
  }
}

let team = [
  Person("Ada Lovelace", "Mathematician"),
  Person("Alan Turing", "Computer scientist"),
  Person("Grace Hopper", "Computer scientist"),
  Person("Katherine Johnson", "Mathematician"),
  Person("Margaret Hamilton", "Software engineer"),
]

final class TeamController: UITableViewController, UITextFieldDelegate {
  private let searchField = UISearchTextField()
  private var shown = team

  override func viewDidLoad() {
    super.viewDidLoad()
    title = "Team"
    navigationController?.navigationBar.prefersLargeTitles = true
    tableView.register(UITableViewCell.self, forCellReuseIdentifier: "person")

    searchField.placeholder = "Search"
    searchField.accessibilityIdentifier = "search-field"
    searchField.autocorrectionType = .no
    searchField.returnKeyType = .search
    searchField.delegate = self
    searchField.addTarget(self, action: #selector(searchChanged), for: .editingChanged)
    let header = UIView(frame: CGRect(x: 0, y: 0, width: 390, height: 52))
    searchField.translatesAutoresizingMaskIntoConstraints = false
    header.addSubview(searchField)
    NSLayoutConstraint.activate([
      searchField.leadingAnchor.constraint(equalTo: header.leadingAnchor, constant: 20),
      searchField.trailingAnchor.constraint(equalTo: header.trailingAnchor, constant: -20),
      searchField.topAnchor.constraint(equalTo: header.topAnchor, constant: 8),
      searchField.bottomAnchor.constraint(equalTo: header.bottomAnchor, constant: -8),
    ])
    tableView.tableHeaderView = header
  }

  override func viewDidLayoutSubviews() {
    super.viewDidLayoutSubviews()
    guard let header = tableView.tableHeaderView, header.frame.width != tableView.bounds.width else {
      return
    }
    header.frame.size.width = tableView.bounds.width
    tableView.tableHeaderView = header
  }

  override func viewWillAppear(_ animated: Bool) {
    super.viewWillAppear(animated)
    tableView.reloadData()
  }

  @objc private func searchChanged() {
    let query = searchField.text ?? ""
    shown = query.isEmpty ? team : team.filter { $0.name.localizedCaseInsensitiveContains(query) }
    tableView.reloadData()
  }

  func textFieldShouldReturn(_ textField: UITextField) -> Bool {
    textField.resignFirstResponder()
    return true
  }

  override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int {
    shown.count
  }

  override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
    let cell = tableView.dequeueReusableCell(withIdentifier: "person", for: indexPath)
    let person = shown[indexPath.row]
    var content = UIListContentConfiguration.subtitleCell()
    content.text = person.name
    content.secondaryText = person.role
    content.secondaryTextProperties.color = .secondaryLabel
    content.image = UIImage(systemName: person.favorite ? "star.fill" : "person.crop.circle")
    content.imageProperties.tintColor = person.favorite ? .systemYellow : .systemBlue
    cell.contentConfiguration = content
    cell.accessoryType = .disclosureIndicator
    return cell
  }

  override func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
    searchField.resignFirstResponder()
    navigationController?.pushViewController(PersonController(person: shown[indexPath.row]), animated: true)
  }
}

final class PersonController: UIViewController {
  private let person: Person
  private let status = UILabel()
  private let button = UIButton(configuration: .filled())

  init(person: Person) {
    self.person = person
    super.init(nibName: nil, bundle: nil)
  }

  required init?(coder: NSCoder) { fatalError("init(coder:) unavailable") }

  override func viewDidLoad() {
    super.viewDidLoad()
    title = person.name
    navigationItem.largeTitleDisplayMode = .always
    view.backgroundColor = .systemGroupedBackground

    let role = UILabel()
    role.text = person.role
    role.font = .preferredFont(forTextStyle: .title3)
    role.textColor = .secondaryLabel

    status.accessibilityIdentifier = "favorite-status"
    status.font = .preferredFont(forTextStyle: .body)

    button.addTarget(self, action: #selector(toggleFavorite), for: .touchUpInside)

    let stack = UIStackView(arrangedSubviews: [role, status, button])
    stack.axis = .vertical
    stack.alignment = .leading
    stack.spacing = 16
    stack.translatesAutoresizingMaskIntoConstraints = false
    view.addSubview(stack)
    NSLayoutConstraint.activate([
      stack.leadingAnchor.constraint(equalTo: view.layoutMarginsGuide.leadingAnchor),
      stack.trailingAnchor.constraint(equalTo: view.layoutMarginsGuide.trailingAnchor),
      stack.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor, constant: 16),
    ])
    render()
  }

  @objc private func toggleFavorite() {
    person.favorite.toggle()
    render()
  }

  private func render() {
    status.text = person.favorite ? "In favorites" : "Not in favorites"
    button.configuration?.title = person.favorite ? "Remove from favorites" : "Add to favorites"
    button.configuration?.image = UIImage(systemName: person.favorite ? "star.slash" : "star")
    button.configuration?.imagePadding = 8
  }
}

final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
  var window: UIWindow?

  func scene(
    _ scene: UIScene,
    willConnectTo session: UISceneSession,
    options connectionOptions: UIScene.ConnectionOptions
  ) {
    guard let windowScene = scene as? UIWindowScene else { return }
    let window = UIWindow(windowScene: windowScene)
    window.rootViewController = UINavigationController(rootViewController: TeamController(style: .insetGrouped))
    window.makeKeyAndVisible()
    self.window = window
  }
}

final class AppDelegate: UIResponder, UIApplicationDelegate {
  func application(
    _ application: UIApplication,
    configurationForConnecting connectingSceneSession: UISceneSession,
    options: UIScene.ConnectionOptions
  ) -> UISceneConfiguration {
    let config = UISceneConfiguration(name: nil, sessionRole: connectingSceneSession.role)
    config.delegateClass = SceneDelegate.self
    return config
  }
}

UIApplicationMain(CommandLine.argc, CommandLine.unsafeArgv, nil, NSStringFromClass(AppDelegate.self))
