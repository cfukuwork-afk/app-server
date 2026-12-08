// Scraplanet の公開ページ（プライバシーポリシー・サポート）— 外部ライブラリなし・Node.js 22
// ゲームの記録は端末の中だけ。このサーバーは説明のページを返すだけで、何も保存しない
'use strict';
const http = require('http');
const PORT = Number(process.env.PORT || 3107);
const page = (t, b) => `<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${t}</title><style>body{font-family:-apple-system,system-ui,sans-serif;max-width:680px;margin:40px auto;padding:0 20px;line-height:1.7;color:#1d232b;background:#fafbfc}h1{font-size:22px}h2{font-size:17px;margin-top:28px}a{color:#0b7a8a}</style><h1>${t}</h1>${b}</html>`;
const PAGES = {
  '/': page('Scraplanet', '<p>廃品だらけの惑星で、掘って、工場をつないで、宇宙船を直して次の惑星へ向かうゲームです。<br>Dig, build an automated factory, repair your ship and fly to the next planet.</p><p><a href="/privacy">プライバシーポリシー / Privacy</a> ・ <a href="/support">サポート / Support</a></p>'),
  '/privacy': page('Scraplanet プライバシーポリシー / Privacy Policy', `<p>最終更新：2026年12月8日</p>
<h2>ゲームの記録</h2><p>遊ぶためにアカウントの登録はいりません。ゲームの記録はお使いの端末の中だけに保存し、開発者のサーバーには送りません。氏名・メールアドレス・位置情報は集めません。</p>
<h2>広告</h2><p>無料版では Google AdMob の広告を表示します（「広告削除」を購入するとバナー広告は表示しません）。Google は広告の配信・不正防止・効果測定のために、端末の広告ID・端末の種類・IPアドレス・クラッシュの情報などを扱うことがあります。トラッキングの許可は、最初の確認画面と端末の設定でいつでも変えられ、許可しなくてもゲームはそのまま遊べます。EU・英国などでは同意の画面を表示します。<a href="https://policies.google.com/privacy">Google のプライバシーポリシー</a></p>
<h2>App 内課金</h2><p>「広告削除」の購入は Apple の仕組みで行われます。支払いの情報を開発者が受け取ることはありません。</p>
<h2>お子さま</h2><p>13歳未満のお子さまの個人情報を意図して集めることはありません。</p>
<h2>English</h2><p>No account is needed. Your game progress is stored only on your device and is never sent to our servers. We do not collect names, email addresses or location. The free version shows Google AdMob ads (banner ads are removed with the "Remove Ads" purchase). Google may process your advertising identifier, device type, IP address and crash information to serve ads, prevent fraud and measure performance. You can change tracking permission at any time; the game works the same without it. Users in the EU/UK see a consent form. Purchases are handled by Apple and we never receive your payment details. We do not knowingly collect personal information from children under 13.</p>
<p>お問い合わせ / Contact: <a href="/support">サポート / Support</a></p>`),
  '/support': page('Scraplanet サポート / Support', `<p>不具合やご意見は、App Store の Scraplanet のページにある「Appのサポート」「デベロッパのWebサイト」、またはレビューからお知らせください。</p>
<h2>よくある質問</h2><p><b>データを引き継げますか？</b> ゲームの記録は端末の中に保存されます。機種変更のときは iPhone のバックアップから復元すると引き継がれます。<br><b>広告削除を買ったのに広告が出る</b> 設定 → 「購入を復元」を押してください。<br><b>工場が止まっている</b> 工場画面の「分析」で、止まっている設備と足りない素材を確認できます。</p>
<h2>English</h2><p>Please send bug reports and feedback through the App Store page of Scraplanet (App Support / Developer Website) or a review.<br><b>Transfer progress?</b> Progress is saved on the device; restoring an iPhone backup brings it over.<br><b>Ads still show after buying Remove Ads?</b> Open Settings → Restore purchases.<br><b>Factory stopped?</b> Open "Analysis" on the factory screen to see stopped machines and missing materials.</p>`)
};
http.createServer((req, res) => {
  const p = (req.url || '/').split('?')[0].replace(/\/+$/, '') || '/';
  const body = PAGES[p];
  if (!body || (req.method !== 'GET' && req.method !== 'HEAD')) { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('not found'); }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=3600' });
  res.end(req.method === 'HEAD' ? undefined : body);
}).listen(PORT, '127.0.0.1', () => console.log('scrap pages on', PORT));
