// 実行方法： node tests/feeCalculator.test.js
'use strict';
process.env.TZ = 'Asia/Tokyo';
const assert = require('assert');
const Fee = require('../feeCalculator.js');

const fee = (memberType, playMinutes, windowMinutes = 0) =>
  Fee.calculateFee({ memberType, playMinutes, windowMinutes }).finalAmount;

let count = 0;
function check(name, actual, expected) {
  assert.strictEqual(actual, expected, `${name}: 期待 ${expected} / 実際 ${actual}`);
  count += 1;
}

// 夜間（昼パックなし）：[分, 会員, 一般]
[
  [0, 0, 0],
  [0.5, 600, 720],
  [10, 600, 720],
  [20, 600, 720],
  [60, 600, 720],
  [64, 600, 720], // 4分は切り捨て
  [65, 700, 840], // 5分は切り上げ
  [120, 1200, 1440],
  [140, 1400, 1680],
  [145, 1500, 1800],
  [151, 1500, 1800],
  [180, 1500, 1800],
  [184, 1500, 1800],
  [190, 1600, 1920], // 3時間10分 = パック + 延長10分
  [320, 2900, 3480], // 5時間20分 = パック + 2時間20分
  [330, 3000, 3600],
  [360, 3000, 3600],
].forEach(([m, member, general]) => {
  check(`会員 ${m}分`, fee('member', m), member);
  check(`学生 ${m}分`, fee('student', m), member);
  check(`一般 ${m}分`, fee('general', m), general);
});

// 昼パック
check('昼 5時間', fee('member', 300, 300), 1500);
check('昼 5時間(一般)', fee('general', 300, 300), 1800);
check('昼 30分は通常料金', fee('member', 30, 30), 600);
check('13-18時 + 時間外20分', fee('member', 320, 300), 1700);
check('13-18時 + 時間外4分', fee('member', 304, 300), 1500);
check('夕方に少しだけ昼時間帯', fee('member', 310, 10), 2800);

// 利用時間の計算（離席・昼時間帯）
const at = (h, m = 0) => new Date(2026, 0, 10, h, m).toISOString();
const usage = (p, now) => Fee.computeUsage(p, new Date(now), Fee.DEFAULT_SETTINGS);

let u = usage({ startTime: at(12, 30), pauseLogs: [] }, at(19));
check('12:30-19:00 合計', u.playMinutes, 390);
check('12:30-19:00 昼', u.windowMinutes, 300);

u = usage({ startTime: at(17), pauseLogs: [{ start: at(17, 30), end: at(18, 30) }] }, at(19));
check('離席を除く合計', u.playMinutes, 60);
check('離席を除く昼', u.windowMinutes, 30);

u = usage({ startTime: at(20), pauseLogs: [], currentPauseStart: at(21) }, at(23));
check('離席中は進まない', u.playMinutes, 60);

u = usage({ startTime: at(20), endTime: at(21, 30), pauseLogs: [] }, at(23));
check('終了後は進まない', u.playMinutes, 90);

u = usage({ startTime: new Date(2026, 0, 10, 12, 55, 30).toISOString(), pauseLogs: [] }, at(18));
check('秒の端数で切り上げない', Fee.calculateFee({ ...u, memberType: 'member' }).finalAmount, 1500);

console.log(`OK: ${count} 件すべて成功`);
