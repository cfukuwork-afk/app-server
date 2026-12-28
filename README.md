# app-server

ConoHa VPS（Ubuntu 24.04）で動かすアプリ用サーバー一式。アプリごとに `apps/<名前>/` を置くと、
https の住所（`<名前>.<IPをハイフンでつないだもの>.sslip.io`）と常駐サービスが自動でできる。

## はじめの1回
ConoHa のコンソールで root にログインして、次を実行する。

    curl -fsSL https://raw.githubusercontent.com/cfukuwork-afk/app-server/main/setup.sh | bash

## そのあと
- GitHub の main に入れた変更は、5分以内にサーバーへ自動で反映される（update.sh）
- データは /srv/data/<アプリ名>/、毎日 4:10 に /srv/backup/ へ保存（14日分）
- 状態の確認: `bash /opt/app-server/status.sh`
- 見張り：2分ごとに各アプリの /health を確かめ、2回続けて応答がなければ再起動（watchdog.sh）。最後の結果は /srv/data/watchdog.json、異常と再起動の記録は /var/log/app-server-watchdog.log

## アプリを足すとき
`apps/<名前>/app.conf`（NAME・PORT・HOSTS）と `apps/<名前>/server.js` を置くだけ。
パスワードや鍵、個人の連絡先はこのリポジトリに入れない（公開リポジトリのため）。

## アプリ一覧
| 名前 | 住所 | 内容 |
|---|---|---|
| tripfold | https://tripfold.160-251-171-249.sslip.io | 旅行の共有（共同編集・写真）、場所探しの使い回し |
| hush | https://hush.160-251-171-249.sslip.io | 静かな作業部屋（友だちと机を並べて作業する） |
| scrap | https://scrap.160-251-171-249.sslip.io/privacy | Scraplanet（ゲーム）のプライバシーポリシーとサポートのページ |
| ladder | https://tripfold.net/ladder/health | Word Ladder（英単語のはしご）のフレンド通信対戦。招待ページ /j/<コード> |
| sutekura | https://tripfold.net/sutekura/health | すてくら（粗大ごみの処分リスト）の家族共有（SSE・APNs）。プライバシー /privacy・サポート /support・招待ページ /j/<コード> |
| geohide | https://tripfold.net/geohide/health | Geohide（地図かくれんぼ）のオンライン対戦。ランダム対戦と友達との部屋（6桁コード）。隠れ場所はサーバーだけが持ち、質問の答え・ヒント・ピンの距離を計算する |
| seolab | https://seolab.160-251-171-249.sslip.io/status | 検索上位のページの形を少しずつ集め（robots.txt を守り数秒おき）、1〜3位に入りやすい形を学習（ロジスティック回帰と勾配ブースティング木）。結果は /report.json。検索語と順位は apps/seolab/seed/ に足す |
| skylab | https://skylab.160-251-171-249.sslip.io/status | SkyLab のデータ収集（予報・太陽風を取得時刻つきで保存。データは非公開） |
