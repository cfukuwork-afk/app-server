// Scraplanet の公開ページ（プライバシーポリシー・サポート）— 外部ライブラリなし・Node.js 22
// ゲームの記録は端末の中だけ。このサーバーは説明のページを返すだけで、何も保存しない
'use strict';
const http = require('http');
const PORT = Number(process.env.PORT || 3107);
const page = (t, b) => `<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${t}</title><style>body{font-family:-apple-system,system-ui,sans-serif;max-width:680px;margin:40px auto;padding:0 20px;line-height:1.7;color:#1d232b;background:#fafbfc}h1{font-size:22px}h2{font-size:17px;margin-top:28px}a{color:#0b7a8a}</style><h1>${t}</h1>${b}</html>`;
const PAGES = {
  '/': page('Scraplanet', '<p>廃品だらけの惑星で、掘って、工場をつないで、宇宙船を直して次の惑星へ向かうゲームです。<br>Dig, build an automated factory, repair your ship and fly to the next planet.</p><p><a href="/privacy">プライバシーポリシー / Privacy</a> ・ <a href="/support">サポート / Support</a></p>'),
  '/privacy': page('Scraplanet プライバシーポリシー / Privacy Policy', `<p>最終更新：2026年12月11日</p>
<h2>ゲームの記録</h2><p>遊ぶためにアカウントの登録はいりません。ゲームの記録はお使いの端末の中だけに保存し、開発者のサーバーには送りません。氏名・メールアドレス・位置情報は集めません。</p>
<h2>広告</h2><p>本アプリは Google AdMob の広告を表示します。広告はあなたの行動に合わせて変えること（パーソナライズ）をせず、ほかのアプリやサイトをまたいだ追跡には使いません。Google は広告の配信・不正防止・効果の測定のために、端末の種類・IPアドレス・クラッシュの情報などを扱うことがあります。EU・英国などでは、最初に同意の画面を表示し、設定の「広告のプライバシー」からいつでも変えられます。<a href="https://policies.google.com/privacy">Google のプライバシーポリシー</a></p>
<h2>App 内課金</h2><p>次の商品は Apple の仕組みで購入されます。支払いの情報を開発者が受け取ることはありません。</p><ul><li>広告削除（買い切り）：バナー広告と途中の全画面広告を表示しません。ごほうび広告は見たいときだけ見られます</li><li>ジェム（消耗型）</li><li>スターターパック（1回だけ購入できます）</li><li>月額パス（自動更新のサブスクリプション）：解約しない限り毎月自動で更新されます。Apple ID の設定からいつでも解約できます</li></ul>
<h2>お子さま</h2><p>13歳未満のお子さまの個人情報を意図して集めることはありません。</p>
<h2>お問い合わせ</h2><p><a href="mailto:info@anzenshorui.com">info@anzenshorui.com</a></p>
<h2>English</h2><p>No account is needed. Your progress is stored only on your device and is never sent to our servers. We do not collect names, email addresses or location.</p><p>The app shows Google AdMob ads. Ads are not personalized and are not used to track you across other apps or websites. Google may process device type, IP address and crash information to serve ads, prevent fraud and measure performance. Users in the EU/UK see a consent form first and can change it anytime from Settings → Ad privacy.</p><p>Purchases are handled by Apple and we never receive your payment details: Remove Ads (one-time; removes banner and interstitial ads, reward ads stay optional), Gems (consumable), Starter Pack (once only), Monthly Pass (auto-renewing subscription that renews every month until canceled; cancel anytime in your Apple ID settings).</p><p>We do not knowingly collect personal information from children under 13.</p>
<p>お問い合わせ / Contact: <a href="mailto:info@anzenshorui.com">info@anzenshorui.com</a> ・ <a href="/support">サポート / Support</a></p>`),
  '/support': page('Scraplanet サポート / Support', `<p>不具合やご意見は <a href="mailto:info@anzenshorui.com">info@anzenshorui.com</a> へお送りください。</p>
<h2>よくある質問</h2><p><b>データを引き継げますか？</b> ゲームの記録は端末の中に保存されます。機種変更のときは iPhone のバックアップから復元すると引き継がれます。<br><b>広告削除や月額パスを買ったのに反映されない</b> 設定 →「購入を復元」を押してください。<br><b>購入が「承認待ち」になった</b> ファミリー共有の承認が済むと、自動でゲームに入ります。<br><b>月額パスを解約したい</b> iPhone の設定 → 自分の名前 → サブスクリプション から解約できます。<br><b>工場が止まっている</b> 工場画面の「分析」で、止まっている設備と足りない素材を確認できます。</p>
<h2>English</h2><p>Please send bug reports and feedback to <a href="mailto:info@anzenshorui.com">info@anzenshorui.com</a>.<br><b>Transfer progress?</b> Progress is saved on the device; restoring an iPhone backup brings it over.<br><b>A purchase did not show up?</b> Open Settings → Restore purchases.<br><b>Purchase waiting for approval?</b> It arrives in the game automatically once Family Sharing approves it.<br><b>Cancel the Monthly Pass?</b> iPhone Settings → your name → Subscriptions.<br><b>Factory stopped?</b> Open "Analysis" on the factory screen to see stopped machines and missing materials.</p>`)
};
http.createServer((req, res) => {
  const p = (req.url || '/').split('?')[0].replace(/\/+$/, '') || '/';
  const body = PAGES[p];
  if (!body || (req.method !== 'GET' && req.method !== 'HEAD')) { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('not found'); }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=3600' });
  res.end(req.method === 'HEAD' ? undefined : body);
}).listen(PORT, '127.0.0.1', () => console.log('scrap pages on', PORT));
