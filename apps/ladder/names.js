'use strict';
// 表示名の確かめ（段階10）。自由なチャットはないので、人に見えるのは表示名と英単語だけ
// - 不適切な語（5言語のよくある罵倒・性的な語・差別語）を含む名前は使えない
// - 連絡先や宣伝（URL・メール・電話番号らしい数字の並び）も使えない
// 判定は文字を正規化してから行う（全角→半角・大文字→小文字・記号と空白を除く・数字の言い換え 0→o 1→i 3→e 4→a 5→s 7→t @→a $→s）
// 語の一覧は控えめにしてあり、完全ではない。漏れは報告と管理者の非表示で補う

// 英語・スペイン語（ローマ字）。部分一致で見る語と、単語として見る語を分ける
const SUB = [
  'fuck', 'fuk', 'shit', 'bitch', 'cunt', 'pussy', 'whore', 'slut', 'nigg', 'fagg', 'retard', 'porn', 'nazi', 'hitler',
  'asshole', 'bastard', 'motherf', 'wank', 'twat', 'vagina', 'boob', 'dildo', 'kkk', 'jizz',
  'mierda', 'pendej', 'cabron', 'maricon', 'chingad', 'culero', 'gilipoll', 'joder',
];
// 人の名前や普通の語の中にも出てくるもの（Hancock・Dickens・grape・diputado など）は単語として見る
const WORD = ['ass', 'fag', 'sex', 'cum', 'hoe', 'tit', 'tits', 'jap', 'chink', 'spic', 'kike', 'gook', 'coon', 'cock', 'dick', 'rape', 'penis', 'anal', 'semen',
  'puta', 'puto', 'coño', 'cono', 'polla', 'verga', 'zorra'];
// 日本語・中国語・韓国語（正規化したあとの部分一致）
const CJK = [
  'ちんこ', 'ちんぽ', 'まんこ', 'セックス', 'せっくす', 'レイプ', 'しね', '死ね', 'ころす', '殺す', 'きちがい', 'キチガイ', '池沼', 'ガイジ', 'がいじ', 'うんこ', 'くそやろう', 'クソ野郎', 'ファック', 'エロ', 'おっぱい', 'シナ人', '支那',
  '操你', '肏', '傻逼', '傻b', '妈的', '他妈', '去死', '鸡巴', '婊子', '屄', '贱人', '色情', '强奸', '狗日',
  '씨발', '시발', '병신', '좆', '개새끼', '썅', '섹스', '보지', '자지', '꺼져', '니미', '미친놈', '죽어',
];
const LEET = { 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't', '@': 'a', $: 's', '!': 'i' };
function norm(s) {
  return String(s).normalize('NFKC').toLowerCase()
    .replace(/[013457@$!]/g, (c) => LEET[c])
    .replace(/[\s._\-+*~'"`^|\\/()[\]{}<>,;:?#%&=]/g, '');
}
const words = (s) => String(s).normalize('NFKC').toLowerCase().replace(/[01345@$]/g, (c) => LEET[c]).split(/[^a-zÀ-ɏ]+/).filter(Boolean);
/** 表示名として使えないなら理由を返す（使えるなら null） */
function nameProblem(name) {
  const raw = String(name || '');
  if (/https?:|www\.|\.(com|net|org|jp|cn|kr|io|me|ly|gg)\b|@[a-z0-9]/i.test(raw)) return 'link';
  if (/\d[\d\s-]{6,}\d/.test(raw)) return 'contact';
  const n = norm(raw);
  for (const w of SUB) if (n.includes(w)) return 'word';
  for (const w of CJK) if (n.includes(norm(w))) return 'word';
  const ws = words(raw);
  for (const w of WORD) if (ws.includes(w)) return 'word';
  return null;
}
module.exports = { nameProblem, _norm: norm };
