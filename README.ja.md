[![Argent: npx @swmansion/argent@latest init](assets/banner.png)](https://argent.swmansion.com)

<p align="center"><a href="README.md">English</a> | <b>日本語</b> | <a href="README.zh-CN.md">简体中文</a></p>

<p align="center"><a href="https://glama.ai/mcp/servers/software-mansion/argent"><img alt="software-mansion/argent MCP server" src="https://glama.ai/mcp/servers/software-mansion/argent/badges/score.svg" /></a></p>

[![Ad](https://swm-delivery.com/www/images/zone-gh-argent-1?n=1)](https://swm-delivery.com/www/delivery/ck-slug.php?zoneid=zone-gh-argent-1&n=1)
[![Ad](https://swm-delivery.com/www/images/zone-gh-argent-2?n=1)](https://swm-delivery.com/www/delivery/ck-slug.php?zoneid=zone-gh-argent-2&n=1)
[![Ad](https://swm-delivery.com/www/images/zone-gh-argent-3?n=1)](https://swm-delivery.com/www/delivery/ck-slug.php?zoneid=zone-gh-argent-3&n=1)

**[Argent](https://argent.swmansion.com) は、コーディングエージェントにアプリを扱うための手と目、そしてデバッガーを与えます。** iOS シミュレーター、Android エミュレーター、実機でアプリを操作し、画面に表示されている内容を確認したうえで、ログ、ネットワークリクエスト、コンポーネントツリー、CPU プロファイルといったアプリの内部まで調べます。そのため、不具合の原因を突き止め、コードを修正し、修正できたことを端末上で確かめられます。

Argent は React Native、Expo、Flutter で作られたアプリやネイティブアプリを、iOS、Android、HarmonyOS、Apple TV、Android TV、Fire TV で扱えます。Electron アプリ、Chromium アプリ、Mac のネイティブアプリにも対応しています。

```bash
npx @swmansion/argent@latest init  # pnpm: pnpm dlx @swmansion/argent@latest init
```

![Argent の操作例](assets/showcase.gif)

## できること

- **操作：** タップ、スワイプ、ピンチ、回転、文字入力、ハードウェアボタンの押下ができます。テレビでは方向キー、デスクトップアプリではマウスとキーボードを使えます。
- **エンドツーエンドテスト：** 一連の操作を一度記録すれば、毎回同じ手順で再生してバグを再現したり、スモークテストを実行したりできます。
- **ビジュアルリグレッションテスト：** スクリーンショットを保存済みの基準画像と比較します。比較には OCR を使い、フォントの違いも考慮します。
- **プロファイリング：** Hermes、React DevTools、Xcode Instruments、Perfetto を使ってレンダリングを調べ、CPU のホットスポットを特定し、ハングの原因を診断できます。
- **デバッグ：** ログの確認、JavaScript の評価、ネイティブと React のコンポーネントツリーの調査ができます。ネイティブの通信に加え、JavaScript からの `XMLHttpRequest`（Axios 経由を含む）や `fetch`（Expo の実装を含む）の呼び出しも確認できます。
- **React Native：** 追加設定なしでアプリをビルド、起動し、変更を繰り返し試せます。

ツールの一覧を確認するには、エージェントに「Argent で何ができる？」と聞いてください。

## どのエージェントからでも使える

エージェントは MCP サーバー、CLI、スキルのいずれからでも Argent を使えます。`init` コマンドを実行すると、Claude Code、Codex、Cursor、[その他のエディター](https://docs.swmansion.com/argent/docs/reference/editors/)向けに設定されます。

## ドキュメント（英語）

[インストール](https://docs.swmansion.com/argent/docs/fundamentals/installation/) · [対応プラットフォーム](https://docs.swmansion.com/argent/docs/fundamentals/supported-platforms/) · [CLI](https://docs.swmansion.com/argent/docs/reference/cli/) · [エディター](https://docs.swmansion.com/argent/docs/reference/editors/)

## プライバシー

テレメトリーはデフォルトで有効です。無効にするには `argent telemetry disable` を実行してください。詳しくは[プライバシー通知](Telemetry.md)をご覧ください。

## ライセンス

Argent は混合ライセンスモデルを採用しています。**ソースコード**は [Apache License 2.0](LICENSE.txt) の下で公開されています。**プロプライエタリなバイナリ**（プラットフォームごとの `bin/<platform>/simulator-server` および `bin/darwin/ax-service` 実行ファイル、ならびに `native-devtools-ios` 内の `.dylib` ファイル）は Software Mansion S.A. の知的財産であり、本プロジェクト内での使用に限りライセンスされます。明示的な書面による許可なく、これらを逆コンパイル、リバースエンジニアリング、または再配布することは禁止されています。Argent を使用することにより、この構成を承認し、同意したものとみなされます。詳細は [LICENSE](LICENSE.txt) をご覧ください。

この翻訳と英語版の README または LICENSE の内容に相違がある場合は、英語版が優先されます。

## Argent は Software Mansion が開発しています

[Software Mansion](https://swmansion.com) は 2012 年に設立された、Web アプリとモバイルアプリの開発経験が豊富なソフトウェア開発会社です。私たちは React Native のコアコントリビューターであり、React Native に関するさまざまな問題の解決に精通しています。理想のプロダクトを形にするお手伝いをします。[開発をご相談ください。](https://swmansion.com/contact/projects?utm_source=argent&utm_medium=readme)

[![Software Mansion](https://logo.swmansion.com/logo?color=white&variant=desktop&width=150&tag=argent-github "Software Mansion")](https://swmansion.com)
