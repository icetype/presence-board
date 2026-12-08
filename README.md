# Presence Board

[日本語](#日本語) · [English](#english)

## 日本語

Presence Board は、研究室や小規模なチーム向けの在室管理システムです。入口の共用タブレットやパソコンで自分の名前をタップし、「実験室」「一時外出」「帰宅」などを選ぶと、同じ画面の在室状況が更新されます。帰り際に鍵を閉めてよいか迷ったときも、誰がどこにいるかを確認できます。

Google スプレッドシートと Google Apps Script で動作します。メンバーや場所はスプレッドシートで変更でき、操作の履歴は月ごとに記録されます。指定した時刻（日本時間）に、まだ在室しているメンバーをメールで知らせることもできます。

### はじめて使うとき

1. [テンプレートスプレッドシート](https://docs.google.com/spreadsheets/d/1rs_7nHPYXUjBowMV9iE3dZaFCQKRNdjUGkJva_h3tdQ/)を開き、**ファイル → コピーを作成** を選びます。アプリのスクリプトも一緒にコピーされます。
2. コピーしたシートで、`users` にメンバーを、`locations` に使いたい場所や状態を登録します。
3. **拡張機能 → Apps Script** を開き、**デプロイ → 新しいデプロイ** を選びます。種類に **ウェブアプリ** を指定してデプロイします。
4. 発行されたウェブアプリのURL（末尾が `/exec`）を開き、端末名（例：`entrance-ipad`）を入力して **専用URLを生成する** を押します。
5. 今操作している端末で使う場合は **在室管理システムを開く** を押します。別の端末で使う場合は、その端末でQRコードを読み取ります。QRコードはブラウザ内で生成されます。URLをコピーしたいときは **専用URLを表示** を開きます。
6. 在室状況が表示されたら、その画面を端末のホーム画面に追加するか、ブックマークします。

導入や通知の設定は[管理者マニュアル](https://docs.google.com/document/d/1aLXh18hwadBRDj0TtehTXwS25bgSF0ulCFcEt-WPE2g/)、日常の操作は[ユーザーマニュアル](https://docs.google.com/document/d/1Itvdnezfv0nHPGv82CrWNFMA-Yv7f8wXjJzXd3Z2mcs/)を参照してください。

### シートの構成

| シート | 内容 |
| --- | --- |
| `users` | メンバーのID（`username`）と日本語名・英語名（`name_ja`, `name_en`）を登録します。 |
| `locations` | 場所や状態のID（`location_id`）、日本語名・英語名（`location_ja`, `location_en`）、表示色（`color`）、アイコン（`icon`）を登録します。 |
| `current_presence` | 各メンバーの現在の在室状況です。アプリが自動で更新し、再構築が必要なときは今月と前月のログを使います。 |
| `logs_YYYY_MM` | 月別の履歴です。メンバーが場所や状態を登録するたびに1行追加されます。 |

### 運用中のアプリを更新するには

今のスプレッドシートと履歴を引き継いで更新できます。

1. 運用中のスプレッドシートで **拡張機能 → Apps Script** を開きます。
2. GitHub で [Code.gs](Code.gs)（サーバー側の処理）と [Index.html](Index.html)（操作画面）を開きます。それぞれ **Raw** から全文をコピーし、Apps Script の同名ファイルの内容を置き換えて保存します。
3. **デプロイ → デプロイを管理** で運用中のウェブアプリを選び、鉛筆のアイコンを押します。**バージョン** で **新バージョン** を選び、**デプロイ** を押します。
4. 共用端末でいつもの画面を再読み込みします。登録済みのURLはそのまま使えます。

### 運用メモ

- ウェブアプリを一般公開すると、URLを知っている人は在室状況を閲覧・更新できます。
- 画面の文字とアイコンのフォントは外部から読み込みます。
- 利用には Google Apps Script と Google スプレッドシートの上限が適用されます。

### ライセンス

[MITライセンス](LICENSE)で公開しています。

## English

Presence Board helps labs and small teams see who is where. On a shared tablet or computer at the entrance, members tap their name and choose a location or status such as “In the lab,” “Stepped out,” or “Gone home.” The list updates on the same screen, so the last person at the door can check whether someone plans to return before locking up.

The app runs on Google Sheets and Google Apps Script. You can edit the list of members and locations in the spreadsheet. The app keeps a monthly log of updates and can email you if anyone is still marked as present at a time you specify (Japan Standard Time).

### First-time setup

1. Open the [spreadsheet template](https://docs.google.com/spreadsheets/d/1rs_7nHPYXUjBowMV9iE3dZaFCQKRNdjUGkJva_h3tdQ/) and choose **File → Make a copy**. The copy includes the app’s script.
2. In your copy, add members to `users` and the locations or statuses you want to offer to `locations`.
3. Open **Extensions → Apps Script**, then choose **Deploy → New deployment**. Select **Web app** as the deployment type and deploy it.
4. Open the web app URL ending in `/exec`. Enter a device name such as `entrance-ipad` and select **Generate**.
5. To use the current device, select **在室管理システムを開く** (Open Presence Board). To use another device, scan the QR code with that device. The setup page generates the code in your browser. To copy the URL, expand **専用URLを表示** (Show device URL).
6. When the status list appears, add that page to the device’s home screen or bookmark it.

The [administrator guide](https://docs.google.com/document/d/1aLXh18hwadBRDj0TtehTXwS25bgSF0ulCFcEt-WPE2g/) covers setup and email notifications. The [user guide](https://docs.google.com/document/d/1Itvdnezfv0nHPGv82CrWNFMA-Yv7f8wXjJzXd3Z2mcs/) covers everyday use. Both guides are in Japanese.

### Spreadsheet tabs

| Tab | Contents |
| --- | --- |
| `users` | Each member’s ID (`username`) and their Japanese and English names (`name_ja`, `name_en`). |
| `locations` | The ID (`location_id`), Japanese and English labels (`location_ja`, `location_en`), display color (`color`), and icon (`icon`) for each location or status. |
| `current_presence` | Each member’s current status. The app updates it automatically and uses logs from the current and previous calendar months if it needs to rebuild it. |
| `logs_YYYY_MM` | A monthly log. The app adds a row each time a member records a location or status. |

### Updating an existing installation

You can update the app and keep your existing spreadsheet and logs.

1. In the spreadsheet you already use, open **Extensions → Apps Script**.
2. On GitHub, open [Code.gs](Code.gs) (server code) and [Index.html](Index.html) (user interface). For each file, select **Raw**, copy the full contents, and replace the contents of the matching file in Apps Script. Save both files.
3. Choose **Deploy → Manage deployments**, select your existing web app, and click the pencil icon. Under **Version**, choose **New version**, then select **Deploy**.
4. Reload the app on the shared device. Your existing device URL still works.

### Operating notes

- If you make the web app public, anyone with the URL can view and update the board.
- The app loads text and icon fonts from external providers.
- Google Apps Script and Google Sheets usage limits apply.

### License

Presence Board is available under the [MIT License](LICENSE).
