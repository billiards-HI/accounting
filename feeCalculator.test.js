/**
 * ==========================================================
 * feeCalculator.js の単体テスト
 * ==========================================================
 * Node.js の assert モジュールのみを使用（外部ライブラリ不要）。
 * 各テストケースは「入力条件」→「手計算での期待値」→「実行結果の突合」
 * という流れで、料金計算ロジックの心臓部にバグがないかを検証する。
 * ==========================================================
 */

'use strict';

const assert = require('assert');
const { calculateFee, ceilTo10MinUnits } = require('../src/feeCalculator');

let passCount = 0;
let failCount = 0;

/**
 * テスト実行用の簡易ヘルパー
 */
function test(name, fn) {
  try {
    fn();
    console.log(`✅ PASS: ${name}`);
    passCount++;
  } catch (err) {
    console.log(`❌ FAIL: ${name}`);
    console.log(`   → ${err.message}`);
    failCount++;
  }
}

// 日付を組み立てるヘルパー（2026-08-03を基準日とする）
function dt(hour, min = 0, sec = 0) {
  return new Date(2026, 7, 3, hour, min, sec); // 月は0始まりなので7=8月
}

// ----------------------------------------------------------
// セクション1：ceilTo10MinUnits の基本動作確認
// ----------------------------------------------------------
test('ceilTo10MinUnits: 0分は0単位', () => {
  assert.strictEqual(ceilTo10MinUnits(0), 0);
});
test('ceilTo10MinUnits: 45分は5単位（切り上げ）', () => {
  assert.strictEqual(ceilTo10MinUnits(45), 5);
});
test('ceilTo10MinUnits: 40分は4単位（ちょうど割り切れる場合）', () => {
  assert.strictEqual(ceilTo10MinUnits(40), 4);
});
test('ceilTo10MinUnits: 41分は5単位（1分でも超えたら切り上げ）', () => {
  assert.strictEqual(ceilTo10MinUnits(41), 5);
});

// ----------------------------------------------------------
// セクション2：通常料金が選ばれるケース（短時間プレイ）
// ----------------------------------------------------------
test('会員・45分・フリータイム対象外 → 通常500円', () => {
  const result = calculateFee({
    actualPlayMinutes: 45,
    memberType: 'member',
    startTime: dt(10, 0),
    endTime: dt(10, 45),
  });
  assert.strictEqual(result.finalAmount, 500);
});

// ----------------------------------------------------------
// セクション3：パック1回が選ばれるケース
// ----------------------------------------------------------
test('会員・2時間40分(160分)・フリータイム対象外 → パック1500円採用', () => {
  const result = calculateFee({
    actualPlayMinutes: 160,
    memberType: 'member',
    startTime: dt(10, 0),
    endTime: dt(12, 40),
  });
  assert.strictEqual(result.finalAmount, 1500);
  assert.strictEqual(result.chosen, 'pack');
});

// ----------------------------------------------------------
// セクション4：パック複数回＋端数の組み合わせが選ばれるケース
// ----------------------------------------------------------
test('会員・6時間50分(410分)・フリータイム対象外 → パック2回+端数=3500円が最安', () => {
  const result = calculateFee({
    actualPlayMinutes: 410,
    memberType: 'member',
    startTime: dt(9, 0),
    endTime: dt(15, 50),
  });
  // 手計算：
  //  通常:      41単位 × 100円 = 4100円
  //  パック0回: 4100円
  //  パック1回: 1500 + ceil(230/10)*100 = 1500+2300 = 3800円
  //  パック2回: 3000 + ceil(50/10)*100  = 3000+500  = 3500円 ← 最安
  //  パック3回: 4500円
  assert.strictEqual(result.finalAmount, 3500);
  assert.strictEqual(result.chosen, 'pack');
});

// ----------------------------------------------------------
// セクション5：フリータイムが選ばれるケース
// ----------------------------------------------------------
test('会員・13:30〜17:45(240分)・フリータイム範囲内 → 1500円採用', () => {
  const result = calculateFee({
    actualPlayMinutes: 240,
    memberType: 'member',
    startTime: dt(13, 30),
    endTime: dt(17, 45),
  });
  // 手計算：
  //  通常:      24単位 × 100円 = 2400円
  //  パック1回: 1500 + ceil(60/10)*100 = 1500+600 = 2100円
  //  フリータイム: 1500円 ← 最安（パックと同額だが、フリータイムも1500なので同額最安）
  assert.strictEqual(result.finalAmount, 1500);
});

test('一般・13:00〜18:00(300分=ちょうど範囲)・フリータイム範囲内 → 1800円採用', () => {
  const result = calculateFee({
    actualPlayMinutes: 300,
    memberType: 'general',
    startTime: dt(13, 0, 0),
    endTime: dt(18, 0, 0),
  });
  // 通常: 30単位×120円=3600円 / パック1回=1800円 / フリータイム=1800円
  // → 最安は1800円（パックとフリータイムが同額）
  assert.strictEqual(result.finalAmount, 1800);
});

// ----------------------------------------------------------
// セクション6：フリータイムの境界値テスト（範囲外にはみ出す場合）
// ----------------------------------------------------------
test('会員・12:50開始(13:00より前)→ フリータイム適用外、通常/パックで計算', () => {
  const result = calculateFee({
    actualPlayMinutes: 70, // 12:50〜14:00
    memberType: 'member',
    startTime: dt(12, 50),
    endTime: dt(14, 0),
  });
  // 通常: ceil(70/10)=7*100=700円 / パック0回=700円(パック1回は1500円で高い)
  // フリータイム対象外なので候補に含まれないはず
  assert.strictEqual(result.finalAmount, 700);
  assert.ok(
    !result.candidates.some((c) => c.label === 'freeTime'),
    'フリータイム候補が誤って含まれています'
  );
});

test('一般・18:00:01終了(18:00をわずかに超過)→ フリータイム適用外', () => {
  const result = calculateFee({
    actualPlayMinutes: 300,
    memberType: 'general',
    startTime: dt(13, 0, 0),
    endTime: dt(18, 0, 1), // 1秒だけ超過
  });
  assert.ok(
    !result.candidates.some((c) => c.label === 'freeTime'),
    '1秒の超過でもフリータイムは適用外であるべき'
  );
});

// ----------------------------------------------------------
// セクション7：学生料金（仮設定＝会員と同額）の確認
// ----------------------------------------------------------
test('学生・2時間40分(160分) → 会員と同じ1500円が採用される（仮設定）', () => {
  const result = calculateFee({
    actualPlayMinutes: 160,
    memberType: 'student',
    startTime: dt(10, 0),
    endTime: dt(12, 40),
  });
  assert.strictEqual(result.finalAmount, 1500);
});

// ----------------------------------------------------------
// セクション8：異常系（入力エラー）のハンドリング確認
// ----------------------------------------------------------
test('actualPlayMinutesが負の場合はエラーを投げる', () => {
  assert.throws(() => {
    calculateFee({
      actualPlayMinutes: -10,
      memberType: 'member',
      startTime: dt(10, 0),
      endTime: dt(11, 0),
    });
  }, /actualPlayMinutes/);
});

test('不正なmemberTypeの場合はエラーを投げる', () => {
  assert.throws(() => {
    calculateFee({
      actualPlayMinutes: 60,
      memberType: 'vip', // 存在しない区分
      startTime: dt(10, 0),
      endTime: dt(11, 0),
    });
  }, /memberType/);
});

test('endTimeがstartTimeより前の場合はエラーを投げる', () => {
  assert.throws(() => {
    calculateFee({
      actualPlayMinutes: 60,
      memberType: 'member',
      startTime: dt(12, 0),
      endTime: dt(10, 0),
    });
  }, /endTime/);
});

// ----------------------------------------------------------
// セクション9：0分プレイ（開始直後に終了した場合）の防御的テスト
// ----------------------------------------------------------
test('0分プレイの場合、料金は0円になる（通常・パックとも）', () => {
  const result = calculateFee({
    actualPlayMinutes: 0,
    memberType: 'member',
    startTime: dt(10, 0),
    endTime: dt(10, 0),
  });
  assert.strictEqual(result.finalAmount, 0);
});

// ----------------------------------------------------------
// 結果サマリー
// ----------------------------------------------------------
console.log('\n==========================================');
console.log(`テスト結果： ${passCount} 件成功 / ${failCount} 件失敗`);
console.log('==========================================');

if (failCount > 0) {
  process.exitCode = 1;
}
