# Poker Coach

[日本語](#日本語) | [English](#english)

---

## 日本語

ブラウザで遊べる、ノーリミットホールデムの練習アプリです。2〜8人のテーブルでBotと対戦し、終わったハンドをAIにレビューしてもらえます。

### 特徴

- **1ファイルで完結:** `index.html` だけで動きます。ビルドも外部ライブラリも不要です。
- **レンジを読むBot:** あなたのアクションからあなたのレンジを推測し、そのレンジに対するエクイティとポットオッズで判断します。Cベット、セミブラフ、3ベット、スロープレイも使います。
- **Botの判断ログ:** Botが各場面であなたをどう読み、なぜその行動をしたかを記録します。レビューでは、ショーダウンがなかったハンドでもBotの手札を公開します。
- **ハンドごとのレビューとセッションの振り返り**（どちらも次の2通りで使えます）。セッションの振り返りには、全ハンドの収支一覧に加えて、直近100ハンドの詳しい履歴（スタック、ボード、各ストリートのアクション、結果、Botのハンド）が入ります。
  - **AI用にコピー:** レビュー用のプロンプトとハンド履歴をコピーして、お好きなAIチャットに貼り付けます。APIキーは不要です。
  - **Claudeでレビュー:** Anthropic APIキーを入れると、アプリ内でレビューが返ってきて、そのまま質問を続けられます。
- **人数とCPUの強さを選べる:** 2人（ヘッズアップ）〜8人。CPUは「標準」と「強い（GTO寄り）」から選べます（次のハンドから反映）。
- **スタックを選べる:** 初期スタック（10〜500bb、初期値100bb）と、スタックを次のハンドに持ち越すか毎ハンドリセットするかを選べます。持ち越しでは、ビッグブラインドを払えなくなった人は初期スタックでリバイします。
- **トーナメントモード:** Botとシットアンドゴーを戦えます。全員がレベル1（10/20）のビッグブラインドで数えた初期スタックから始め、ブラインドは1〜4周ごと（1周 = 残っている人数分のハンド）に上がります。チップがなくなった人はリバイせず敗退です。あなたが敗退するか優勝すると終了し、順位を表示します。人数・初期スタック・ブラインドの上がり方の変更は次のトーナメントから反映されます。途中でキャッシュに切り替えても、戻せば続きから再開します。
- **日本語と英語の切り替え**
- **成績の保存:** 進行中のハンドとセッション成績（収支、bb/100など）を、ブラウザ内に保存します。「リセット」を押すまで残ります。

### 遊び方

1. https://yoshio-yzoe.github.io/poker-coach/ にアクセスします（または `index.html` をブラウザで開きます）。
2. 人数、CPUの強さ、スタックの設定を選び、Botとハンドをプレイします（初期設定では、各100bbから始めてスタックを持ち越します）。
3. ハンドが終わったら「このハンドをレビュー」を押します。複数ハンドをまとめて見たいときは「セッションを振り返る」を押します。
4. 「AI用にコピー」でAIチャットに貼り付けるか、「Claudeでレビュー」を使います。

### APIキーについて

- APIキーは、ブラウザから Anthropic API に直接送信されます。このアプリ用のサーバーはありません。
- 「このブラウザに保存する」は**初期状態でオン**で、キーはブラウザの localStorage に保存されます。共有のPCではオフにしてください。
- 利用料金は、ご自身の Anthropic アカウントに請求されます。
- モデルは「AI設定」で変更できます（初期値: `claude-sonnet-5-5`）。

### Botについて

「標準」はルールベースのBotです。「強い」は、プリフロップに人数ごと（2〜8人）にCFRで解いたレンジ表を使い、フロップ以降は、2人のテーブルと、3〜8人のテーブルでプリフロップに2人まで絞られたハンドでは自己対戦（CFR）で学習した表（2人用・3〜6人用・7〜8人用）を、それ以外では自己対戦で調整したルールベースの判断を使います。どちらも厳密なGTOではありません（オープンソースのソルバーは AGPL で、ヘッズアップのポストフロップ専用かつ計算が重いため組み込んでいません）。

- 「標準」はプリフロップのハンド評価に Chen 式を使います。「強い」は解いたレンジ表に従って混合戦略でプレイします。表にない展開（解いた木にないアクションや、ほとんど起きないので収録していないライン）になったハンドでは、エクイティから作ったハンド順位とポジション別のオープンレンジに戻ります。レンジ表は100bbで解いたものなので、使うのは有効スタックが70〜150bbのときだけです。それ以外の深さでも同じ判断に戻ります。
- 「強い」がルールベースで打つフロップ以降（主に、3人以上がフロップを見たハンド）は、ベットが大きく、マルチウェイではブラフをしません。Bot同士の対戦で調整したため、コールの多い相手から大きく取る方向に偏っています。
- あなたのレンジは、アクションごとに重み付けで絞り込みます。
- エクイティはモンテカルロ法で計算します。

人間らしい判断はしますが、偏りもあります（後半のストリートの大きなベットはバリュー寄り、など）。AIレビューはBotの攻略法ではなく、GTOや人間相手に通用する考え方であなたのプレイを評価します。

### 「強い」CPUの再学習（開発者向け）

「強い」のプリフロップのレンジ表（CFRで解いたもの）と判断パラメータは、`tools/train/` のツールで生成して `index.html` に埋め込んでいます。再学習の手順は [tools/train/README.md](tools/train/README.md) を参照してください（英語）。

### 今後の予定

- アプリ内レビューで、Claudeに加えて Grok API（xAI）も選べるようにする予定です。

### ライセンス

MIT（[LICENSE](LICENSE)）

---

## English

A browser-based practice app for no-limit hold'em. Play against bots at a 2- to 8-player table, then get an AI review of each hand you finish.

### Features

- **Single file:** Everything runs from `index.html`. No build step or dependencies.
- **Range-reading bot:** It estimates your range from your actions and decides by comparing its equity against that range with the pot odds. It c-bets, semi-bluffs, 3-bets and slow-plays.
- **Bot decision log:** Records how the bot read you at each decision and why it acted. Reviews reveal the bot's hand even when there was no showdown.
- **Hand reviews and session reviews** (both available in two ways). A session review includes the result of every hand plus full histories of the last 100 hands (stacks, board, actions on each street, result and the bots' hands).
  - **Copy for AI:** Copies a review prompt and the hand history so you can paste them into any AI chat. No API key needed.
  - **Review with Claude:** Add an Anthropic API key to get reviews in the app and ask follow-up questions.
- **Choose the table size and CPU strength:** 2 (heads-up) to 8 players, and "Standard" or "Strong (GTO-inspired)" bots (applies from the next hand).
- **Choose the stacks:** Set the starting stack (10-500bb, 100bb by default) and whether stacks carry over to the next hand or reset every hand. When stacks carry over, anyone who can no longer post the big blind rebuys for the starting stack.
- **Tournament mode:** Play a sit-and-go against the bots. Everyone starts with the starting stack in big blinds of level 1 (10/20), the blinds go up every 1-4 orbits (one orbit = one hand per player left), and busted players are out with no rebuys. It ends when you bust or win, and shows your finishing place. Changing the table size, starting stack or blind speed applies from the next tournament; switching to cash and back resumes the tournament.
- **Japanese and English UI**
- **Saved progress:** The current hand and your session stats (net result, bb/100, etc.) are stored in your browser until you select "Reset".

### How to play

1. Visit https://yoshio-yzoe.github.io/poker-coach/, or open `index.html` in a browser.
2. Pick the table size, CPU strength and stack settings, then play (by default everyone starts with 100bb and stacks carry over).
3. When a hand ends, select "Review this hand". To look back over several hands, select "Review session".
4. Use "Copy for AI" to paste into an AI chat, or "Review with Claude".

### About the API key

- Your key is sent directly from your browser to the Anthropic API. This app has no server.
- "Remember in this browser" is **on by default**, so the key is stored in localStorage. Turn it off on shared computers.
- Usage is billed to your own Anthropic account.
- You can change the model in AI settings (default: `claude-sonnet-5-5`).

### About the bot

"Standard" is a rule-based bot. "Strong" plays preflop from range tables solved with CFR for each table size (2-8 players), and postflop from tables learned by CFR self-play in heads-up games and in hands at 3-8 player tables where only two players see the flop (separate tables for heads-up, 3-6 and 7-8 players). Everywhere else it uses rule-based logic tuned by self-play. Neither is exact GTO. (Open-source solvers are AGPL-licensed, heads-up postflop only and too slow to embed here.)

- "Standard" ranks preflop hands with the Chen formula. "Strong" plays mixed strategies from the solved tables. When a hand leaves the tables (an action the solved tree does not have, or a line too rare to be stored), it falls back to a ranking built from equity and positional opening ranges. The tables were solved at 100bb, so they are only used while the effective stack is 70-150bb; at other depths it uses the same fallback.
- Where "Strong" plays postflop by rules (mainly hands where three or more players see the flop), it bets big and does not bluff multiway. It was tuned in bot-vs-bot play, so it leans toward extracting value from opponents who call too much.
- Your range is narrowed by reweighting hands after each of your actions.
- Equity is computed by Monte Carlo simulation.

It plays in a human-like way but has tendencies (for example, its big late-street bets are value-heavy). AI reviews don't teach you to exploit the bots; they judge your play by GTO and by what works against human players.

### Retraining the Strong CPU (for developers)

The Strong CPU's preflop strategies (solved with CFR) and its decision parameters are generated by the tools in `tools/train/` and embedded in `index.html`. See [tools/train/README.md](tools/train/README.md) for how to rerun them.

### Roadmap

- In-app reviews will support the Grok API (xAI) as well as Claude.

### License

MIT (see [LICENSE](LICENSE))
