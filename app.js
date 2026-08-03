/**
 * ==========================================================
 * ビリヤード店 業務支援システム - メインロジック (Phase 1 MVP)
 * ==========================================================
 * 依存: feeCalculator.js (window.BilliardFee), db.js (window.BilliardDB)
 *
 * 実装範囲（設計書 v1.0 準拠）：
 *  - テーブル(台)管理・受付・プレイ中操作（開始/一時離席/再開/終了）
 *  - ドリンク/フード加算
 *  - 最安値自動計算による会計確定・割り勘
 *  - PINログイン（簡易）による設定画面ガード
 *  - JSONバックアップ/復元
 *  - 本日の売上サマリー（簡易版。グラフ等の本格分析はPhase3で対応）
 *
 * 未実装（次フェーズ予定）：
 *  - 来店アラート・常連分析（Phase2）
 *  - 売上ダッシュボード グラフ（Phase3）
 *  - QRコード同期（Phase4以降）
 * ==========================================================
 */

'use strict';

// ----------------------------------------------------------
// セクション1：定数・グローバル状態
// ----------------------------------------------------------
const TABLE_IDS = ['table_1', 'table_2', 'table_3', 'table_4'];
const TABLE_LABELS = { table_1: '1番テーブル', table_2: '2番テーブル', table_3: '3番テーブル', table_4: '4番テーブル' };

const MEMBER_TYPE_LABELS = { member: '会員', general: '一般', student: '学生' };

/** @type {{ settings: object, tables: Record<string, object> }} */
const appState = {
  settings: null,
  tables: {},
  isAdmin: false,
};

let tickTimer = null;

// ----------------------------------------------------------
// セクション2：初期化
// ----------------------------------------------------------
async function initApp() {
  // 設定の読み込み（無ければデフォルトを保存）
  const savedSettings = await BilliardDB.get('settings', 'config');
  if (savedSettings) {
    appState.settings = savedSettings.value;
  } else {
    appState.settings = JSON.parse(JSON.stringify(BilliardFee.DEFAULT_SETTINGS));
    await BilliardDB.put('settings', { key: 'config', value: appState.settings });
  }

  // テーブル状態の読み込み（無ければ4台とも「空き」で初期化）
  const savedTables = await BilliardDB.getAll('tables');
  const savedMap = {};
  savedTables.forEach((t) => (savedMap[t.tableId] = t));

  for (const tableId of TABLE_IDS) {
    if (savedMap[tableId]) {
      appState.tables[tableId] = savedMap[tableId];
    } else {
      const emptyTable = createEmptyTableState(tableId);
      appState.tables[tableId] = emptyTable;
      await BilliardDB.put('tables', emptyTable);
    }
  }

  renderAll();

  // 1秒ごとに経過時間・目安料金を再計算して表示更新
  tickTimer = setInterval(renderTables, 1000);
}

function createEmptyTableState(tableId) {
  return {
    tableId,
    status: 'empty', // 'empty' | 'active' | 'paused'
    customerName: null,
    memberType: null,
    startTime: null, // ISO文字列
    pauseLogs: [], // [{start, end}] (ISO文字列)
    currentPauseStart: null,
    drinks: [], // [price, price, ...]
    food: [], // [price, price, ...]
  };
}

// ----------------------------------------------------------
// セクション3：時間・料金計算ヘルパー
// ----------------------------------------------------------

/**
 * テーブル状態から「実プレイ時間（分・現在時刻基準）」を算出する
 * @param {object} table
 * @param {Date} [now]
 * @returns {number}
 */
function computeActualPlayMinutes(table, now = new Date()) {
  if (!table.startTime) return 0;
  const start = new Date(table.startTime);
  const totalElapsedMs = now - start;

  let pausedMs = 0;
  for (const log of table.pauseLogs) {
    pausedMs += new Date(log.end) - new Date(log.start);
  }
  if (table.status === 'paused' && table.currentPauseStart) {
    pausedMs += now - new Date(table.currentPauseStart);
  }

  const actualMs = Math.max(totalElapsedMs - pausedMs, 0);
  return actualMs / 60000;
}

/**
 * テーブルのドリンク・フード合計金額
 */
function computeExtrasTotal(table) {
  const drinkTotal = table.drinks.reduce((a, b) => a + b, 0);
  const foodTotal = table.food.reduce((a, b) => a + b, 0);
  return { drinkTotal, foodTotal, extrasTotal: drinkTotal + foodTotal };
}

/**
 * テーブルの現在の目安料金（プレイ料金のみ）を算出する
 */
function computeCurrentPlayFee(table, now = new Date()) {
  if (!table.startTime || !table.memberType) return 0;
  const actualPlayMinutes = computeActualPlayMinutes(table, now);
  const start = new Date(table.startTime);
  const result = BilliardFee.calculateFee({
    actualPlayMinutes,
    memberType: table.memberType,
    startTime: start,
    endTime: now,
    settings: appState.settings,
  });
  return result.finalAmount;
}

function formatMinutes(totalMinutes) {
  const m = Math.floor(totalMinutes);
  const h = Math.floor(m / 60);
  const rem = m % 60;
  return h > 0 ? `${h}時間${rem}分` : `${rem}分`;
}

function formatTime(isoString) {
  const d = new Date(isoString);
  return d.toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' });
}

function formatYen(amount) {
  return `¥${amount.toLocaleString('ja-JP')}`;
}

// ----------------------------------------------------------
// セクション4：受付・プレイ操作
// ----------------------------------------------------------

async function startSession(tableId, customerName, memberType) {
  const table = appState.tables[tableId];
  table.status = 'active';
  table.customerName = customerName && customerName.trim() ? customerName.trim() : '一見様';
  table.memberType = memberType;
  table.startTime = new Date().toISOString();
  table.pauseLogs = [];
  table.currentPauseStart = null;
  table.drinks = [];
  table.food = [];
  await BilliardDB.put('tables', table);
  renderAll();
}

async function addExtra(tableId, price, kind) {
  const table = appState.tables[tableId];
  if (table.status === 'empty') return;
  if (kind === 'drink') table.drinks.push(price);
  else table.food.push(price);
  await BilliardDB.put('tables', table);
  renderTables();
}

async function togglePause(tableId) {
  const table = appState.tables[tableId];
  const now = new Date().toISOString();
  if (table.status === 'active') {
    table.status = 'paused';
    table.currentPauseStart = now;
  } else if (table.status === 'paused') {
    table.pauseLogs.push({ start: table.currentPauseStart, end: now });
    table.currentPauseStart = null;
    table.status = 'active';
  }
  await BilliardDB.put('tables', table);
  renderTables();
}

/**
 * 「終了」ボタン。会計確認モーダルを開く（この時点ではまだ確定しない）
 */
function endSessionPrompt(tableId) {
  openCheckoutModal(tableId);
}

/**
 * 会計確定。売上として記録し、テーブルを「空き」に戻す。
 */
async function confirmCheckout(tableId, splitCount) {
  const table = appState.tables[tableId];
  const now = new Date();

  // 一時離席中に終了した場合、開いているままの離席区間を閉じる
  if (table.status === 'paused' && table.currentPauseStart) {
    table.pauseLogs.push({ start: table.currentPauseStart, end: now.toISOString() });
    table.currentPauseStart = null;
  }

  const actualPlayMinutes = computeActualPlayMinutes(table, now);
  const start = new Date(table.startTime);
  const feeResult = BilliardFee.calculateFee({
    actualPlayMinutes,
    memberType: table.memberType,
    startTime: start,
    endTime: now,
    settings: appState.settings,
  });
  const { drinkTotal, foodTotal, extrasTotal } = computeExtrasTotal(table);
  const totalAmount = feeResult.finalAmount + extrasTotal;

  const sessionRecord = {
    sessionId: `session_${Date.now()}_${tableId}`,
    tableId,
    customerName: table.customerName,
    memberType: table.memberType,
    startTime: table.startTime,
    endTime: now.toISOString(),
    pauseLogs: table.pauseLogs,
    actualPlayMinutes: Math.round(actualPlayMinutes),
    playFee: feeResult.finalAmount,
    feeType: feeResult.chosen,
    drinks: table.drinks,
    food: table.food,
    drinkTotal,
    foodTotal,
    totalAmount,
    splitCount: splitCount || 1,
    dateKey: now.toISOString().slice(0, 10), // YYYY-MM-DD（本日集計用）
  };
  await BilliardDB.put('sales', sessionRecord);

  // 顧客情報を更新（一見様は記録しない）
  if (table.customerName && table.customerName !== '一見様') {
    await upsertCustomer(table.customerName, totalAmount, now);
  }

  // テーブルをリセット
  const emptyState = createEmptyTableState(tableId);
  appState.tables[tableId] = emptyState;
  await BilliardDB.put('tables', emptyState);

  closeModal();
  renderAll();
}

async function upsertCustomer(name, amountSpent, visitDate) {
  const customerId = name; // MVPでは氏名をキーとして簡易管理（将来的に会員番号キーへ拡張可能）
  const existing = await BilliardDB.get('customers', customerId);
  const record = existing || {
    customerId,
    name,
    visitCount: 0,
    totalSpent: 0,
    firstVisit: visitDate.toISOString(),
  };
  record.visitCount += 1;
  record.totalSpent += amountSpent;
  record.lastVisit = visitDate.toISOString();
  await BilliardDB.put('customers', record);
}

// ----------------------------------------------------------
// セクション5：モーダル（受付／会計）
// ----------------------------------------------------------

function closeModal() {
  const overlay = document.getElementById('modal-overlay');
  overlay.classList.add('hidden');
  overlay.innerHTML = '';
}

async function openReceptionModal(tableId) {
  const customers = await BilliardDB.getAll('customers');
  const overlay = document.getElementById('modal-overlay');
  overlay.classList.remove('hidden');
  overlay.innerHTML = `
    <div class="modal">
      <h2>受付：${TABLE_LABELS[tableId]}</h2>
      <label class="field-label">お客様名</label>
      <input id="recep-name" type="text" value="一見様" list="customer-list" />
      <datalist id="customer-list">
        ${customers.map((c) => `<option value="${escapeHtml(c.name)}"></option>`).join('')}
      </datalist>

      <label class="field-label">区分</label>
      <div class="radio-group">
        <label><input type="radio" name="memberType" value="member" checked /> 会員</label>
        <label><input type="radio" name="memberType" value="general" /> 一般</label>
        <label><input type="radio" name="memberType" value="student" /> 学生</label>
      </div>

      <div class="modal-actions">
        <button class="btn btn-secondary" id="recep-cancel">キャンセル</button>
        <button class="btn btn-primary" id="recep-start">開始</button>
      </div>
    </div>
  `;

  document.getElementById('recep-cancel').addEventListener('click', closeModal);
  document.getElementById('recep-name').addEventListener('focus', (e) => {
    if (e.target.value === '一見様') e.target.select();
  });
  document.getElementById('recep-start').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    if (btn.disabled) return; // 連打・二重送信を防止
    btn.disabled = true;
    const name = document.getElementById('recep-name').value;
    const memberType = document.querySelector('input[name="memberType"]:checked').value;
    await startSession(tableId, name, memberType);
    closeModal();
  });
}

function openCheckoutModal(tableId) {
  const table = appState.tables[tableId];
  const now = new Date();
  const actualPlayMinutes = computeActualPlayMinutes(table, now);
  const start = new Date(table.startTime);
  const feeResult = BilliardFee.calculateFee({
    actualPlayMinutes,
    memberType: table.memberType,
    startTime: start,
    endTime: now,
    settings: appState.settings,
  });
  const { drinkTotal, foodTotal, extrasTotal } = computeExtrasTotal(table);
  const totalAmount = feeResult.finalAmount + extrasTotal;

  const overlay = document.getElementById('modal-overlay');
  overlay.classList.remove('hidden');

  const renderSplit = (splitCount) => {
    if (splitCount <= 1) return '';
    const perPerson = Math.ceil(totalAmount / splitCount / 10) * 10; // 10円単位で切り上げ
    return `<p class="split-result">${splitCount}人で割る場合：1人あたり ${formatYen(perPerson)}</p>`;
  };

  overlay.innerHTML = `
    <div class="modal">
      <h2>会計確認：${TABLE_LABELS[tableId]}（${escapeHtml(table.customerName)}様）</h2>
      <table class="checkout-table">
        <tr><td>実プレイ時間</td><td>${formatMinutes(actualPlayMinutes)}</td></tr>
        <tr><td>遊技料金</td><td>${formatYen(feeResult.finalAmount)}（${feeTypeLabel(feeResult.chosen)}）</td></tr>
        <tr><td>ドリンク</td><td>${formatYen(drinkTotal)}</td></tr>
        <tr><td>フード</td><td>${formatYen(foodTotal)}</td></tr>
        <tr class="total-row"><td>合計</td><td>${formatYen(totalAmount)}</td></tr>
      </table>

      <div class="split-buttons">
        <button class="btn btn-small" data-split="1">割り勘なし</button>
        <button class="btn btn-small" data-split="2">2人</button>
        <button class="btn btn-small" data-split="3">3人</button>
        <button class="btn btn-small" data-split="4">4人</button>
      </div>
      <div id="split-result-area"></div>

      <div class="modal-actions">
        <button class="btn btn-secondary" id="checkout-cancel">キャンセル</button>
        <button class="btn btn-primary" id="checkout-confirm">会計確定</button>
      </div>
    </div>
  `;

  let currentSplit = 1;
  overlay.querySelectorAll('[data-split]').forEach((btn) => {
    btn.addEventListener('click', () => {
      currentSplit = parseInt(btn.dataset.split, 10);
      document.getElementById('split-result-area').innerHTML = renderSplit(currentSplit);
    });
  });

  document.getElementById('checkout-cancel').addEventListener('click', closeModal);
  document.getElementById('checkout-confirm').addEventListener('click', (e) => {
    const btn = e.currentTarget;
    if (btn.disabled) return; // 連打・二重送信を防止
    btn.disabled = true;
    confirmCheckout(tableId, currentSplit);
  });
}

function feeTypeLabel(chosen) {
  if (chosen === 'normal') return '通常料金';
  if (chosen === 'pack') return '3時間パック適用';
  if (chosen === 'freeTime') return 'フリータイム適用';
  return chosen;
}

function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str == null ? '' : String(str);
  return div.innerHTML;
}

// ----------------------------------------------------------
// セクション6：PINログイン・設定画面
// ----------------------------------------------------------

function openPinModal(onSuccess) {
  const overlay = document.getElementById('modal-overlay');
  overlay.classList.remove('hidden');
  overlay.innerHTML = `
    <div class="modal">
      <h2>PINコード入力</h2>
      <input id="pin-input" type="password" inputmode="numeric" maxlength="8" placeholder="PINコード" />
      <p id="pin-error" class="error-text hidden">PINコードが違います</p>
      <div class="modal-actions">
        <button class="btn btn-secondary" id="pin-cancel">キャンセル</button>
        <button class="btn btn-primary" id="pin-submit">確認</button>
      </div>
    </div>
  `;
  document.getElementById('pin-cancel').addEventListener('click', closeModal);
  const submit = () => {
    const value = document.getElementById('pin-input').value;
    if (value === appState.settings.pin) {
      closeModal();
      onSuccess();
    } else {
      document.getElementById('pin-error').classList.remove('hidden');
    }
  };
  document.getElementById('pin-submit').addEventListener('click', submit);
  document.getElementById('pin-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') submit();
  });
}

function openSettingsModal() {
  const s = appState.settings;
  const overlay = document.getElementById('modal-overlay');
  overlay.classList.remove('hidden');
  overlay.innerHTML = `
    <div class="modal modal-wide">
      <h2>設定</h2>

      <h3>料金設定</h3>
      ${['general', 'member', 'student']
        .map(
          (type) => `
        <div class="settings-row">
          <span class="settings-row-label">${MEMBER_TYPE_LABELS[type]}${type === 'student' ? '（仮設定）' : ''}</span>
          <label>1時間 <input type="number" id="s-${type}-hourly" value="${s.pricing[type].hourly}" /></label>
          <label>10分 <input type="number" id="s-${type}-per10" value="${s.pricing[type].per10min}" /></label>
          <label>3hパック <input type="number" id="s-${type}-pack" value="${s.pricing[type].pack3h}" /></label>
        </div>
      `
        )
        .join('')}

      <h3>フリータイム</h3>
      <div class="settings-row">
        <label>開始 <input type="number" id="s-ft-start" value="${s.freeTime.startHour}" min="0" max="23" /></label>
        <label>終了 <input type="number" id="s-ft-end" value="${s.freeTime.endHour}" min="0" max="23" /></label>
        <label>会員料金 <input type="number" id="s-ft-member" value="${s.freeTime.memberPrice}" /></label>
        <label>一般料金 <input type="number" id="s-ft-general" value="${s.freeTime.generalPrice}" /></label>
      </div>

      <h3>ドリンク・フード</h3>
      <div class="settings-row">
        ${s.drinkPrices.map((p, i) => `<label>ドリンク${i + 1} <input type="number" id="s-drink-${i}" value="${p}" /></label>`).join('')}
        <label>フード <input type="number" id="s-food" value="${s.foodPrice}" /></label>
      </div>

      <h3>PINコード変更</h3>
      <div class="settings-row">
        <label>新しいPIN <input type="text" id="s-pin" value="${s.pin}" /></label>
      </div>

      <h3>バックアップ／復元</h3>
      <div class="settings-row">
        <button class="btn btn-secondary" id="export-btn">JSONバックアップをダウンロード</button>
        <label class="btn btn-secondary file-label">
          JSONを復元
          <input type="file" id="import-input" accept="application/json" style="display:none" />
        </label>
      </div>
      <p id="import-msg" class="hint-text"></p>

      <div class="modal-actions">
        <button class="btn btn-secondary" id="settings-cancel">閉じる</button>
        <button class="btn btn-primary" id="settings-save">保存</button>
      </div>
    </div>
  `;

  document.getElementById('settings-cancel').addEventListener('click', closeModal);
  document.getElementById('settings-save').addEventListener('click', saveSettingsFromForm);
  document.getElementById('export-btn').addEventListener('click', exportBackup);
  document.getElementById('import-input').addEventListener('change', importBackup);
}

async function saveSettingsFromForm() {
  const s = appState.settings;
  const invalidFields = [];

  /**
   * 数値入力欄を読み取り、未入力・NaN・負数の場合は不正フィールドとして記録する。
   * これにより「欄を空にしたまま保存 → 黙って0円になる」という事故を防ぐ。
   * @param {string} id
   * @param {string} label エラーメッセージに表示する項目名
   * @returns {number|null} 不正な場合は null
   */
  function readNumber(id, label) {
    const raw = document.getElementById(id).value;
    const num = Number(raw);
    if (raw === '' || Number.isNaN(num) || num < 0) {
      invalidFields.push(label);
      return null;
    }
    return num;
  }

  const pendingPricing = {};
  ['general', 'member', 'student'].forEach((type) => {
    const typeLabel = MEMBER_TYPE_LABELS[type];
    pendingPricing[type] = {
      hourly: readNumber(`s-${type}-hourly`, `${typeLabel}：1時間料金`),
      per10min: readNumber(`s-${type}-per10`, `${typeLabel}：10分料金`),
      pack3h: readNumber(`s-${type}-pack`, `${typeLabel}：3時間パック料金`),
    };
  });

  const pendingFreeTime = {
    startHour: readNumber('s-ft-start', 'フリータイム：開始時刻'),
    endHour: readNumber('s-ft-end', 'フリータイム：終了時刻'),
    memberPrice: readNumber('s-ft-member', 'フリータイム：会員料金'),
    generalPrice: readNumber('s-ft-general', 'フリータイム：一般料金'),
  };

  const pendingDrinkPrices = s.drinkPrices.map((_, i) => readNumber(`s-drink-${i}`, `ドリンク${i + 1}の価格`));
  const pendingFoodPrice = readNumber('s-food', 'フードの価格');

  // 不正な値が1つでもあれば、何も保存せずにここで中止する
  if (invalidFields.length > 0) {
    alert(
      `以下の項目が未入力、または不正な値（マイナス値など）です。\n保存を中止しました。内容をご確認ください：\n\n・${invalidFields.join('\n・')}`
    );
    return;
  }

  // ここまで来た時点で全項目が有効な数値であることが保証されている
  ['general', 'member', 'student'].forEach((type) => {
    s.pricing[type].hourly = pendingPricing[type].hourly;
    s.pricing[type].per10min = pendingPricing[type].per10min;
    s.pricing[type].pack3h = pendingPricing[type].pack3h;
  });
  s.freeTime.startHour = pendingFreeTime.startHour;
  s.freeTime.endHour = pendingFreeTime.endHour;
  s.freeTime.memberPrice = pendingFreeTime.memberPrice;
  s.freeTime.generalPrice = pendingFreeTime.generalPrice;
  s.freeTime.studentPrice = s.freeTime.memberPrice; // 仮設定：学生=会員と同額を維持

  s.drinkPrices = pendingDrinkPrices;
  s.foodPrice = pendingFoodPrice;
  s.pin = document.getElementById('s-pin').value || s.pin;

  await BilliardDB.put('settings', { key: 'config', value: s });
  closeModal();
  renderAll();
}

async function exportBackup() {
  const [settingsRec, tables, sales, customers] = await Promise.all([
    BilliardDB.get('settings', 'config'),
    BilliardDB.getAll('tables'),
    BilliardDB.getAll('sales'),
    BilliardDB.getAll('customers'),
  ]);
  const backup = {
    exportedAt: new Date().toISOString(),
    settings: settingsRec ? settingsRec.value : null,
    tables,
    sales,
    customers,
  };
  const blob = new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `billiard_backup_${new Date().toISOString().slice(0, 10)}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

async function importBackup(event) {
  const file = event.target.files[0];
  if (!file) return;
  const msgEl = document.getElementById('import-msg');
  try {
    const text = await file.text();
    const data = JSON.parse(text);
    if (!data || typeof data !== 'object') throw new Error('不正なファイル形式です');

    if (data.settings) await BilliardDB.put('settings', { key: 'config', value: data.settings });
    if (Array.isArray(data.tables)) await BilliardDB.replaceAll('tables', data.tables);
    if (Array.isArray(data.sales)) await BilliardDB.replaceAll('sales', data.sales);
    if (Array.isArray(data.customers)) await BilliardDB.replaceAll('customers', data.customers);

    msgEl.textContent = '復元が完了しました。ページを再読み込みします。';
    msgEl.classList.remove('error-text');
    setTimeout(() => location.reload(), 1200);
  } catch (err) {
    msgEl.textContent = `復元に失敗しました：${err.message}`;
    msgEl.classList.add('error-text');
  }
}

// ----------------------------------------------------------
// セクション7：本日の売上サマリー
// ----------------------------------------------------------
async function renderTodaySummary() {
  const sales = await BilliardDB.getAll('sales');
  const todayKey = new Date().toISOString().slice(0, 10);
  const todaySales = sales.filter((s) => s.dateKey === todayKey);
  const total = todaySales.reduce((sum, s) => sum + s.totalAmount, 0);
  const count = todaySales.length;

  const el = document.getElementById('today-summary');
  el.innerHTML = `本日の売上：<strong>${formatYen(total)}</strong>（${count}組）`;
}

// ----------------------------------------------------------
// セクション8：描画
// ----------------------------------------------------------
function renderAll() {
  renderTables();
  renderTodaySummary();
}

function renderTables() {
  const now = new Date();
  const grid = document.getElementById('table-grid');
  grid.innerHTML = TABLE_IDS.map((tableId) => renderTableCard(appState.tables[tableId], now)).join('');

  // イベントバインド（毎回再生成しているため都度バインドする）
  TABLE_IDS.forEach((tableId) => {
    const table = appState.tables[tableId];
    const cardEl = document.getElementById(`card-${tableId}`);
    if (!cardEl) return;

    if (table.status === 'empty') {
      cardEl.querySelector('.btn-reception').addEventListener('click', () => openReceptionModal(tableId));
    } else {
      cardEl.querySelectorAll('[data-drink]').forEach((btn) => {
        btn.addEventListener('click', () => addExtra(tableId, Number(btn.dataset.drink), 'drink'));
      });
      const foodBtn = cardEl.querySelector('[data-food]');
      if (foodBtn) foodBtn.addEventListener('click', () => addExtra(tableId, Number(foodBtn.dataset.food), 'food'));

      cardEl.querySelector('.btn-pause').addEventListener('click', (e) => {
        const btn = e.currentTarget;
        if (btn.disabled) return; // 連打防止（押した直後の一瞬だけ無効化）
        btn.disabled = true;
        togglePause(tableId).finally(() => {
          btn.disabled = false;
        });
      });
      cardEl.querySelector('.btn-end').addEventListener('click', () => endSessionPrompt(tableId));
    }
  });
}

function renderTableCard(table, now) {
  const label = TABLE_LABELS[table.tableId];

  if (table.status === 'empty') {
    return `
      <div class="table-card empty" id="card-${table.tableId}">
        <h3>${label}</h3>
        <p class="status-text">空き</p>
        <button class="btn btn-primary btn-reception">受付</button>
      </div>
    `;
  }

  const s = appState.settings;
  const actualPlayMinutes = computeActualPlayMinutes(table, now);
  const currentFee = computeCurrentPlayFee(table, now);
  const { drinkTotal, foodTotal, extrasTotal } = computeExtrasTotal(table);
  const totalSoFar = currentFee + extrasTotal;
  const statusClass = table.status === 'paused' ? 'paused' : 'active';
  const statusLabel = table.status === 'paused' ? '一時離席中' : 'プレイ中';

  return `
    <div class="table-card ${statusClass}" id="card-${table.tableId}">
      <h3>${label}</h3>
      <p class="status-text">${statusLabel}</p>
      <p class="customer-name">${escapeHtml(table.customerName)} 様（${MEMBER_TYPE_LABELS[table.memberType]}）</p>
      <p class="start-time">開始 ${formatTime(table.startTime)}</p>
      <p class="elapsed-time">経過 ${formatMinutes(actualPlayMinutes)}</p>
      <p class="current-fee">現在の目安：${formatYen(totalSoFar)}
        <span class="sub-fee">（プレイ ${formatYen(currentFee)} ／ 飲食 ${formatYen(extrasTotal)}）</span>
      </p>

      <div class="extras-row">
        ${s.drinkPrices.map((p) => `<button class="btn btn-small" data-drink="${p}">D ${p}円</button>`).join('')}
        <button class="btn btn-small" data-food="${s.foodPrice}">F ${s.foodPrice}円</button>
      </div>

      <div class="control-row">
        <button class="btn btn-warn btn-pause">${table.status === 'paused' ? '再開' : '一時離席'}</button>
        <button class="btn btn-danger btn-end">終了</button>
      </div>
    </div>
  `;
}

// ----------------------------------------------------------
// セクション9：ヘッダー操作（設定ボタン）
// ----------------------------------------------------------
function bindHeaderEvents() {
  document.getElementById('settings-btn').addEventListener('click', () => {
    openPinModal(openSettingsModal);
  });
}

// ----------------------------------------------------------
// セクション10：起動
// ----------------------------------------------------------
window.addEventListener('DOMContentLoaded', () => {
  bindHeaderEvents();
  initApp();
});

// デバッグ・動作確認用に内部状態を window 経由でも参照できるようにする
// （const/let のトップレベル変数は window の直接プロパティにはならないため）
window.appState = appState;
window.computeActualPlayMinutes = computeActualPlayMinutes;
window.computeExtrasTotal = computeExtrasTotal;
window.computeCurrentPlayFee = computeCurrentPlayFee;
