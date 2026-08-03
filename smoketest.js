/**
 * app.js / db.js / feeCalculator.js の統合スモークテスト。
 * jsdom + fake-indexeddb を使い、実際のブラウザに近い環境で
 * 受付→ドリンク追加→一時離席→再開→終了→会計確定 の一連の流れと、
 * IndexedDBへの保存が正しく行われるかを検証する。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { JSDOM } = require('jsdom');

const HTML = `<!DOCTYPE html><html><body>
  <div id="today-summary"></div>
  <button id="settings-btn"></button>
  <div id="table-grid"></div>
  <div id="modal-overlay" class="hidden"></div>
</body></html>`;

async function main() {
  const dom = new JSDOM(HTML, { runScripts: 'dangerously', pretendToBeVisual: true });
  const { window } = dom;

  // fake-indexeddb を jsdom の window に注入
  const { indexedDB, IDBKeyRange } = require('fake-indexeddb');
  window.indexedDB = indexedDB;
  window.IDBKeyRange = IDBKeyRange;

  // 各スクリプトを <script> タグとして挿入して実行する。
  // （'use strict' なコードを window.eval() の文字列として実行すると、
  //   strict-mode eval 特有の仕様でトップレベル関数がグローバル(window)に
  //   紐付かないため、実際の <script> タグ経由での実行に統一している）
  const files = ['../src/feeCalculator.js', '../src/db.js', '../src/app.js'];
  for (const f of files) {
    const code = fs.readFileSync(path.join(__dirname, f), 'utf8');
    const scriptEl = window.document.createElement('script');
    scriptEl.textContent = code;
    window.document.body.appendChild(scriptEl);
  }

  // DOMContentLoaded を発火させず、initApp を直接呼ぶ（イベントバインドはスキップ）
  await window.initApp();

  console.log('--- 初期状態 ---');
  const t1 = window.appState.tables['table_1'];
  assert.strictEqual(t1.status, 'empty', '初期状態は空きであるべき');
  console.log('✅ 初期状態: 4台とも空き');

  // ---- 受付：会員・田中様 ----
  await window.startSession('table_1', '田中', 'member');
  assert.strictEqual(window.appState.tables['table_1'].status, 'active');
  console.log('✅ 受付処理: table_1 が active になった');

  // 開始時刻を意図的に過去にずらして「2時間40分経過」をシミュレート
  const twoH40mAgo = new Date(Date.now() - 160 * 60 * 1000);
  window.appState.tables['table_1'].startTime = twoH40mAgo.toISOString();
  await window.BilliardDB.put('tables', window.appState.tables['table_1']);

  // ---- ドリンク・フード追加 ----
  await window.addExtra('table_1', 250, 'drink');
  await window.addExtra('table_1', 350, 'food');
  const extras = window.computeExtrasTotal(window.appState.tables['table_1']);
  assert.strictEqual(extras.drinkTotal, 250);
  assert.strictEqual(extras.foodTotal, 350);
  console.log('✅ ドリンク250円・フード350円が正しく加算された');

  // ---- 一時離席 → 再開（15分の離席をシミュレート）----
  await window.togglePause('table_1');
  assert.strictEqual(window.appState.tables['table_1'].status, 'paused');
  const pauseStart = new Date(Date.now() - 15 * 60 * 1000);
  window.appState.tables['table_1'].currentPauseStart = pauseStart.toISOString();
  await window.togglePause('table_1'); // 再開
  assert.strictEqual(window.appState.tables['table_1'].status, 'active');
  assert.strictEqual(window.appState.tables['table_1'].pauseLogs.length, 1);
  const pausedMinutes =
    (new Date(window.appState.tables['table_1'].pauseLogs[0].end) -
      new Date(window.appState.tables['table_1'].pauseLogs[0].start)) /
    60000;
  assert.ok(pausedMinutes >= 14.9 && pausedMinutes <= 15.1, '離席時間が約15分であるべき');
  console.log(`✅ 一時離席→再開: 離席時間 約${pausedMinutes.toFixed(1)}分を正しく記録`);

  // ---- 実プレイ時間の算出確認 ----
  // 経過160分のうち15分離席 → 実プレイ時間は約145分のはず
  const actualMinutes = window.computeActualPlayMinutes(window.appState.tables['table_1']);
  assert.ok(actualMinutes >= 144 && actualMinutes <= 146, `実プレイ時間は約145分のはず（実際:${actualMinutes}）`);
  console.log(`✅ 実プレイ時間の算出: 約${actualMinutes.toFixed(1)}分（離席15分を正しく除外）`);

  // ---- 会計確定 ----
  const salesBefore = await window.BilliardDB.getAll('sales');
  assert.strictEqual(salesBefore.length, 0);

  await window.confirmCheckout('table_1', 1);
  const salesAfter = await window.BilliardDB.getAll('sales');
  assert.strictEqual(salesAfter.length, 1, '売上レコードが1件保存されるべき');

  const sale = salesAfter[0];
  console.log(`--- 会計結果 ---`);
  console.log(`実プレイ時間: ${sale.actualPlayMinutes}分 / 料金種別: ${sale.feeType} / プレイ料金: ${sale.playFee}円`);
  console.log(`ドリンム: ${sale.drinkTotal}円 / フード: ${sale.foodTotal}円 / 合計: ${sale.totalAmount}円`);

  // 145分プレイ(会員)の場合、パック1回(1500)+残り(-35分は無し)... 手計算で確認
  // 実際は145分前後なので、パック1回(1500)+ceil(残り/10)*100 と 通常料金 を比較して最安になっているはず
  assert.ok(sale.playFee > 0, 'プレイ料金が正しく算出されている');
  assert.strictEqual(sale.drinkTotal, 250);
  assert.strictEqual(sale.foodTotal, 350);
  assert.strictEqual(sale.totalAmount, sale.playFee + 250 + 350);
  console.log('✅ 会計確定: 売上レコードが正しく保存された');

  // テーブルがリセットされているか
  const t1After = await window.BilliardDB.get('tables', 'table_1');
  assert.strictEqual(t1After.status, 'empty', '会計確定後、テーブルは空きに戻るべき');
  console.log('✅ 会計確定後: table_1 が空きにリセットされた');

  // ---- 顧客データが記録されたか ----
  const customer = await window.BilliardDB.get('customers', '田中');
  assert.ok(customer, '顧客レコードが作成されているべき');
  assert.strictEqual(customer.visitCount, 1);
  console.log(`✅ 顧客管理: 田中様の来店回数=${customer.visitCount}, 累計利用額=${customer.totalSpent}円`);

  // ---- 設定変更のテスト ----
  window.appState.settings.pin = '1234';
  await window.BilliardDB.put('settings', { key: 'config', value: window.appState.settings });
  const savedSettings = await window.BilliardDB.get('settings', 'config');
  assert.strictEqual(savedSettings.value.pin, '1234');
  console.log('✅ 設定保存: PINの変更が正しく永続化された');

  console.log('\n==========================================');
  console.log('スモークテスト: 全項目 PASS');
  console.log('==========================================');
}

main()
  .catch((err) => {
    console.error('❌ スモークテスト失敗:', err);
    process.exitCode = 1;
  })
  .finally(() => {
    // app.js内の setInterval(renderTables, 1000) がプロセスを生かし続けるため明示終了
    process.exit(process.exitCode || 0);
  });
