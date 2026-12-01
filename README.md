# Poker Coach

[日本語](#日本語) | [English](#english)

---

## 日本語

ブラウザで遊べる、ノーリミットホールデムの練習アプリです。2〜8人のテーブルでBotと対戦し、終わったハンドをAIにレビューしてもらえます。

### 特徴

- **1ファイルで完結:** `index.html` だけで動きます。ビルドも外部ライブラリも不要です。
- **レンジを読むBot:** あなたのアクションからあなたのレンジを推測し、そのレンジに対するエクイティとポットオッズで判断します。Cベット、セミブラフ、3ベット、スロープレイも使います。
- **Botの判断ログ:** Botが各場面であなたをどう読み、なぜその行動をしたかを記録します。レビューでは、ショーダウンがなかったハンドでもBotの手札を公開します。
- **ハンドごとのレビューとセッションの振り返り**（どちらも次の2通りで使えます）
  - **AI用にコピー:** レビュー用のプロンプトとハンド履歴をコピーして、お好きなAIチャットに貼り付けます。APIキーは不要です。
  - **Claudeでレビュー:** Anthropic APIキーを入れると、アプリ内でレビューが返ってきて、そのまま質問を続けられます。
- **人数とCPUの強さを選べる:** 2人（ヘッズアップ）〜8人。CPUは「標準」と「強い（GTO寄り）」から選べます（次のハンドから反映）。
- **日本語と英語の切り替え**
- **成績の保存:** 進行中のハンドとセッション成績（収支、bb/100など）を、ブラウザ内に保存します。「リセット」を押すまで残ります。

### 遊び方

1. https://yoshio-yzoe.github.io/poker-coach/ にアクセスします（または `index.html` をブラウザで開きます）。
2. 人数とCPUの強さを選び、Botとハンドをプレイします（スタックは毎ハンド各100bb）。
3. ハンドが終わったら「このハンドをレビュー」を押します。複数ハンドをまとめて見たいときは「セッションを振り返る」を押します。
4. 「AI用にコピー」でAIチャットに貼り付けるか、「Claudeでレビュー」を使います。

### APIキーについて

- APIキーは、ブラウザから Anthropic API に直接送信されます。このアプリ用のサーバーはありません。
- 「このブラウザに保存する」は**初期状態でオン**で、キーはブラウザの localStorage に保存されます。共有のPCではオフにしてください。
- 利用料金は、ご自身の Anthropic アカウントに請求されます。
- モデルは「AI設定」で変更できます（初期値: `claude-sonnet-5-5`）。

### Botについて

どちらのCPUも GTO ソルバーではなく、ルールベースのBotです。「強い」は、ポジション別のオープンレンジ、エクイティ実現率を考慮したコール判断、ベットサイズに応じたブラフ比率など、GTOの考え方を取り入れた近似です（オープンソースのソルバーは AGPL で、ヘッズアップのポストフロップ専用かつ計算が重いため組み込んでいません）。

- 「標準」はプリフロップのハンド評価に Chen 式を使います。「強い」はランダムなハンドに対するエクイティから作ったハンド順位を使います。
- あなたのレンジは、アクションごとに重み付けで絞り込みます。
- エクイティはモンテカルロ法で計算します。

人間らしい判断はしますが、偏りもあります（後半のストリートの大きなベットはバリュー寄り、など）。その偏りを見つけて突くのも練習の一部です。

### ライセンス

MIT（[LICENSE](LICENSE)）

---

## English

A browser-based practice app for no-limit hold'em. Play against bots at a 2- to 8-player table, then get an AI review of each hand you finish.

### Features

- **Single file:** Everything runs from `index.html`. No build step or dependencies.
- **Range-reading bot:** It estimates your range from your actions and decides by comparing its equity against that range with the pot odds. It c-bets, semi-bluffs, 3-bets and slow-plays.
- **Bot decision log:** Records how the bot read you at each decision and why it acted. Reviews reveal the bot's hand even when there was no showdown.
- **Hand reviews and session reviews** (both available in two ways)
  - **Copy for AI:** Copies a review prompt and the hand history so you can paste them into any AI chat. No API key needed.
  - **Review with Claude:** Add an Anthropic API key to get reviews in the app and ask follow-up questions.
- **Choose the table size and CPU strength:** 2 (heads-up) to 8 players, and "Standard" or "Strong (GTO-inspired)" bots (applies from the next hand).
- **Japanese and English UI**
- **Saved progress:** The current hand and your session stats (net result, bb/100, etc.) are stored in your browser until you select "Reset".

### How to play

1. Visit https://yoshio-yzoe.github.io/poker-coach/, or open `index.html` in a browser.
2. Pick the table size and CPU strength, then play (everyone starts each hand with 100bb).
3. When a hand ends, select "Review this hand". To look back over several hands, select "Review session".
4. Use "Copy for AI" to paste into an AI chat, or "Review with Claude".

### About the API key

- Your key is sent directly from your browser to the Anthropic API. This app has no server.
- "Remember in this browser" is **on by default**, so the key is stored in localStorage. Turn it off on shared computers.
- Usage is billed to your own Anthropic account.
- You can change the model in AI settings (default: `claude-sonnet-5-5`).

### About the bot

Neither CPU level is a GTO solver; both are rule-based. "Strong" approximates GTO ideas: positional opening ranges, calls discounted by equity realization, and bluff ratios tied to bet size. (Open-source solvers are AGPL-licensed, heads-up postflop only and too slow to embed here.)

- "Standard" ranks preflop hands with the Chen formula; "Strong" uses a ranking built from equity against random hands.
- Your range is narrowed by reweighting hands after each of your actions.
- Equity is computed by Monte Carlo simulation.

It plays in a human-like way but has tendencies (for example, its big late-street bets are value-heavy). Spotting and exploiting them is part of the practice.

### License

MIT (see [LICENSE](LICENSE))
