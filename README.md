# Heads-Up Poker Coach

[日本語](#日本語) | [English](#english)

---

## 日本語

ブラウザで遊べる、ヘッズアップ・ノーリミットホールデムの練習アプリです。Botと対戦し、終わったハンドをAIにレビューしてもらえます。

### 特徴

- **1ファイルで完結:** `index.html` だけで動きます。ビルドも外部ライブラリも不要です。
- **レンジを読むBot:** あなたのアクションからあなたのレンジを推測し、そのレンジに対するエクイティとポットオッズで判断します。Cベット、セミブラフ、3ベット、スロープレイも使います。
- **Botの判断ログ:** Botが各場面であなたをどう読み、なぜその行動をしたかを記録します。レビューでは、ショーダウンがなかったハンドでもBotの手札を公開します。
- **ハンドごとのレビューとセッションの振り返り**（どちらも次の2通りで使えます）
  - **AI用にコピー:** レビュー用のプロンプトとハンド履歴をコピーして、お好きなAIチャットに貼り付けます。APIキーは不要です。
  - **Claudeでレビュー:** Anthropic APIキーを入れると、アプリ内でレビューが返ってきて、そのまま質問を続けられます。
- **日本語と英語の切り替え**
- **成績の保存:** 進行中のハンドとセッション成績（収支、bb/100など）を、ブラウザ内に保存します。「リセット」を押すまで残ります。

### 遊び方

1. `index.html` をブラウザで開きます（または GitHub Pages の URL にアクセスします）。
2. Botとハンドをプレイします（スタックは各100bb）。
3. ハンドが終わったら「このハンドをレビュー」を押します。複数ハンドをまとめて見たいときは「セッションを振り返る」を押します。
4. 「AI用にコピー」でAIチャットに貼り付けるか、「Claudeでレビュー」を使います。

### APIキーについて

- APIキーは、ブラウザから Anthropic API に直接送信されます。このアプリ用のサーバーはありません。
- 「このブラウザに保存する」は**初期状態でオン**で、キーはブラウザの localStorage に保存されます。共有のPCではオフにしてください。
- 利用料金は、ご自身の Anthropic アカウントに請求されます。
- モデルは「AI設定」で変更できます（初期値: `claude-sonnet-5-5`）。

### Botについて

このBotは GTO ソルバーではなく、簡易なルールベースのBotです。

- プリフロップのハンド評価には Chen 式を使っています。
- あなたのレンジは、アクションごとに重み付けで絞り込みます。
- エクイティはモンテカルロ法で計算します。

人間らしい判断はしますが、偏りもあります（後半のストリートの大きなベットはバリュー寄り、など）。その偏りを見つけて突くのも練習の一部です。

### GitHub Pages で公開する

1. このリポジトリを GitHub に push します。
2. Settings → Pages を開き、Source を「Deploy from a branch」、Branch を `main` と `/ (root)` にします。
3. 数分後に `https://<ユーザー名>.github.io/<リポジトリ名>/` で遊べるようになります。

### ライセンス

MIT（[LICENSE](LICENSE)）

---

## English

A browser-based practice app for heads-up no-limit hold'em. Play against a bot, then get an AI review of each hand you finish.

### Features

- **Single file:** Everything runs from `index.html`. No build step or dependencies.
- **Range-reading bot:** It estimates your range from your actions and decides by comparing its equity against that range with the pot odds. It c-bets, semi-bluffs, 3-bets and slow-plays.
- **Bot decision log:** Records how the bot read you at each decision and why it acted. Reviews reveal the bot's hand even when there was no showdown.
- **Hand reviews and session reviews** (both available in two ways)
  - **Copy for AI:** Copies a review prompt and the hand history so you can paste them into any AI chat. No API key needed.
  - **Review with Claude:** Add an Anthropic API key to get reviews in the app and ask follow-up questions.
- **Japanese and English UI**
- **Saved progress:** The current hand and your session stats (net result, bb/100, etc.) are stored in your browser until you select "Reset".

### How to play

1. Open `index.html` in a browser, or visit the GitHub Pages URL.
2. Play hands against the bot (100bb stacks).
3. When a hand ends, select "Review this hand". To look back over several hands, select "Review session".
4. Use "Copy for AI" to paste into an AI chat, or "Review with Claude".

### About the API key

- Your key is sent directly from your browser to the Anthropic API. This app has no server.
- "Remember in this browser" is **on by default**, so the key is stored in localStorage. Turn it off on shared computers.
- Usage is billed to your own Anthropic account.
- You can change the model in AI settings (default: `claude-sonnet-5-5`).

### About the bot

The bot is a simple rule-based opponent, not a GTO solver.

- Preflop hand strength uses the Chen formula.
- Your range is narrowed by reweighting hands after each of your actions.
- Equity is computed by Monte Carlo simulation.

It plays in a human-like way but has tendencies (for example, its big late-street bets are value-heavy). Spotting and exploiting them is part of the practice.

### Publish on GitHub Pages

1. Push this repository to GitHub.
2. Open Settings → Pages, set Source to "Deploy from a branch" and Branch to `main` and `/ (root)`.
3. After a few minutes it's playable at `https://<username>.github.io/<repository>/`.

### License

MIT (see [LICENSE](LICENSE))
