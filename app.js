/**
 * ==========================================================
 * ビリヤード店 業務支援システム - メインロジック (v2: 顧客/伝票管理版)
 * ==========================================================
 * 依存: feeCalculator.js (window.BilliardFee), db.js (window.BilliardDB)
 *
 * v1からの設計変更点：
 *  - 「テーブル」が主役 → 「伝票（ticket）」が主役に変更
 *  - 1つのテーブルに複数の伝票が同時に存在できる
 *    （後から来たお客様が同じテーブルで別会計になるケースに対応）
 *  - テーブルは、伝票が持つ「タグ」の1つに過ぎない（後から変更も可能）
 *  - ドリンク・フード・備品を「注文明細（items）」として統一管理し、
 *    1件ずつ編集・取消できるようにした
 *  - 「備品」ボタン：品名・金額を自由入力できる
 *  - 割り勘は2〜6人まで対応
 *
 * 実装範囲（変更なし）：
 *  - 最安値自動計算（feeCalculator.js、無変更）
 *  - 簡易PINログインによる設定画面ガード
 *  - JSONバックアップ/復元
 *  - 本日の売上サマリー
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
const SPLIT_OPTIONS = [1, 2, 3, 4, 5, 6];

/** @type {{ settings: object, tickets: Record<string, object> }} */
const appState = {
  settings: null,
  tickets: {},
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

  // 現在開いている伝票をすべて読み込む（0件〜何件でもよい）
  const savedTickets = await BilliardDB.getAll('tickets');
  appState.tickets = {};
  savedTickets.forEach((t) => {
    appState.tickets[t.ticketId] = t;
  });

  renderAll();

  // 1秒ごとに経過時間・目安料金を再計算して表示更新
  tickTimer = setInterval(renderTicketList, 1000);
}

function generateId(prefix) {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

function createEmptyTicket(tableId, customerName, memberType, partySize) {
  return {
    ticketId: generateId('ticket'),
    tableId,
    customerName: customerName && customerName.trim() ? customerName.trim() : '一見様',
    memberType,
    partySize: partySize && partySize > 0 ? partySize : 1,
    status: 'active', // 'active' | 'paused'
    startTime: new Date().toISOString(),
    pauseLogs: [], // [{start, end}] (ISO文字列)
    currentPauseStart: null,
    items: [], // [{itemId, kind: 'drink'|'food'|'misc', label, price}]
  };
}

// ----------------------------------------------------------
// セクション3：時間・料金計算ヘルパー
// ----------------------------------------------------------

/**
 * 伝票から「実プレイ時間（分・現在時刻基準）」を算出する
 * @param {object} ticket
 * @param {Date} [now]
 * @returns {number}
 */
function computeActualPlayMinutes(ticket, now = new Date()) {
  if (!ticket.startTime) return 0;
  const start = new Date(ticket.startTime);
  const totalElapsedMs = now - start;

  let pausedMs = 0;
  for (const log of ticket.pauseLogs) {
    pausedMs += new Date(log.end) - new Date(log.start);
  }
  if (ticket.status === 'paused' && ticket.currentPauseStart) {
    pausedMs += now - new Date(ticket.currentPauseStart);
  }

  const actualMs = Math.max(totalElapsedMs - pausedMs, 0);
  return actualMs / 60000;
}

/**
 * 伝票の注文明細（ドリンク・フード・備品）の内訳と合計を算出する
 */
function computeItemsTotal(ticket) {
  let drinkTotal = 0;
  let foodTotal = 0;
  let miscTotal = 0;
  for (const item of ticket.items) {
    if (item.kind === 'drink') drinkTotal += item.price;
    else if (item.kind === 'food') foodTotal += item.price;
    else miscTotal += item.price;
  }
  return { drinkTotal, foodTotal, miscTotal, itemsTotal: drinkTotal + foodTotal + miscTotal };
}

/**
 * 伝票の現在の目安料金（プレイ料金のみ）を算出する
 */
function computeCurrentPlayFee(ticket, now = new Date()) {
  if (!ticket.startTime || !ticket.memberType) return 0;
  const actualPlayMinutes = computeActualPlayMinutes(ticket, now);
  const start = new Date(ticket.startTime);
  const result = BilliardFee.calculateFee({
    actualPlayMinutes,
    memberType: ticket.memberType,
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

/**
 * 現在、各テーブルに何件の伝票が開いているかを集計する
 * @returns {Record<string, number>}
 */
function countTicketsByTable() {
  const counts = {};
  TABLE_IDS.forEach((id) => (counts[id] = 0));
  Object.values(appState.tickets).forEach((t) => {
    if (counts[t.tableId] !== undefined) counts[t.tableId] += 1;
  });
  return counts;
}

// ----------------------------------------------------------
// セクション4：受付・伝票操作
// ----------------------------------------------------------

async function createTicket(tableId, customerName, memberType, partySize) {
  const ticket = createEmptyTicket(tableId, customerName, memberType, partySize);
  appState.tickets[ticket.ticketId] = ticket;
  await BilliardDB.put('tickets', ticket);
  renderAll();
}

async function reassignTable(ticketId, newTableId) {
  const ticket = appState.tickets[ticketId];
  if (!ticket) return;
  ticket.tableId = newTableId;
  await BilliardDB.put('tickets', ticket);
  renderAll();
}

async function addItem(ticketId, kind, label, price) {
  const ticket = appState.tickets[ticketId];
  if (!ticket) return;
  ticket.items.push({ itemId: generateId('item'), kind, label, price });
  await BilliardDB.put('tickets', ticket);
  renderTicketList();
}

async function removeItem(ticketId, itemId) {
  const ticket = appState.tickets[ticketId];
  if (!ticket) return;
  const target = ticket.items.find((i) => i.itemId === itemId);
  if (!target) return;
  const ok = confirm(`「${target.label}（${formatYen(target.price)}）」を取り消しますか？`);
  if (!ok) return;
  ticket.items = ticket.items.filter((i) => i.itemId !== itemId);
  await BilliardDB.put('tickets', ticket);
  renderTicketList();
}

async function updateItem(ticketId, itemId, newLabel, newPrice) {
  const ticket = appState.tickets[ticketId];
  if (!ticket) return;
  const item = ticket.items.find((i) => i.itemId === itemId);
  if (!item) return;
  item.label = newLabel;
  item.price = newPrice;
  await BilliardDB.put('tickets', ticket);
  renderTicketList();
}

async function togglePause(ticketId) {
  const ticket = appState.tickets[ticketId];
  if (!ticket) return;
  const now = new Date().toISOString();
  if (ticket.status === 'active') {
    ticket.status = 'paused';
    ticket.currentPauseStart = now;
  } else if (ticket.status === 'paused') {
    ticket.pauseLogs.push({ start: ticket.currentPauseStart, end: now });
    ticket.currentPauseStart = null;
    ticket.status = 'active';
  }
  await BilliardDB.put('tickets', ticket);
  renderTicketList();
}

/**
 * 「終了」ボタン。会計確認モーダルを開く（この時点ではまだ確定しない）
 */
function endTicketPrompt(ticketId) {
  openCheckoutModal(ticketId);
}

/**
 * 会計確定。売上として記録し、伝票を削除（クローズ）する。
 */
async function confirmCheckout(ticketId, splitCount) {
  const ticket = appState.tickets[ticketId];
  if (!ticket) return;
  const now = new Date();

  // 一時離席中に終了した場合、開いているままの離席区間を閉じる
  if (ticket.status === 'paused' && ticket.currentPauseStart) {
    ticket.pauseLogs.push({ start: ticket.currentPauseStart, end: now.toISOString() });
    ticket.currentPauseStart = null;
  }

  const actualPlayMinutes = computeActualPlayMinutes(ticket, now);
  const start = new Date(ticket.startTime);
  const feeResult = BilliardFee.calculateFee({
    actualPlayMinutes,
    memberType: ticket.memberType,
    startTime: start,
    endTime: now,
    settings: appState.settings,
  });
  const { drinkTotal, foodTotal, miscTotal, itemsTotal } = computeItemsTotal(ticket);
  const totalAmount = feeResult.finalAmount + itemsTotal;

  const sessionRecord = {
    sessionId: generateId('session'),
    ticketId: ticket.ticketId,
    tableId: ticket.tableId,
    customerName: ticket.customerName,
    memberType: ticket.memberType,
    partySize: ticket.partySize,
    startTime: ticket.startTime,
    endTime: now.toISOString(),
    pauseLogs: ticket.pauseLogs,
    actualPlayMinutes: Math.round(actualPlayMinutes),
    playFee: feeResult.finalAmount,
    feeType: feeResult.chosen,
    items: ticket.items,
    drinkTotal,
    foodTotal,
    miscTotal,
    itemsTotal,
    totalAmount,
    splitCount: splitCount || 1,
    dateKey: now.toISOString().slice(0, 10), // YYYY-MM-DD（本日集計用）
  };
  await BilliardDB.put('sales', sessionRecord);

  // 顧客情報を更新（一見様は記録しない）
  if (ticket.customerName && ticket.customerName !== '一見様') {
    await upsertCustomer(ticket.customerName, totalAmount, now);
  }

  // 伝票をクローズ（テーブルの「枠」ではないので、単純に削除する）
  delete appState.tickets[ticketId];
  await BilliardDB.delete('tickets', ticketId);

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
// セクション5：モーダル（受付／会計／備品／明細編集）
// ----------------------------------------------------------

function closeModal() {
  const overlay = document.getElementById('modal-overlay');
  overlay.classList.add('hidden');
  overlay.innerHTML = '';
}

async function openReceptionModal() {
  const customers = await BilliardDB.getAll('customers');
  const counts = countTicketsByTable();
  // 一番空いているテーブルをデフォルト選択にする
  const defaultTableId = TABLE_IDS.slice().sort((a, b) => counts[a] - counts[b])[0];

  const overlay = document.getElementById('modal-overlay');
  overlay.classList.remove('hidden');
  overlay.innerHTML = `
    <div class="modal">
      <h2>新規受付</h2>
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

      <label class="field-label">テーブル</label>
      <select id="recep-table">
        ${TABLE_IDS.map(
          (id) =>
            `<option value="${id}" ${id === defaultTableId ? 'selected' : ''}>${TABLE_LABELS[id]}（現在${counts[id]}組）</option>`
        ).join('')}
      </select>

      <label class="field-label">人数</label>
      <input id="recep-partysize" type="number" value="1" min="1" max="20" />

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
    const tableId = document.getElementById('recep-table').value;
    const partySize = Number(document.getElementById('recep-partysize').value) || 1;
    await createTicket(tableId, name, memberType, partySize);
    closeModal();
  });
}

/**
 * 「備品追加」モーダル：品名・金額を自由入力する
 */
function openMiscItemModal(ticketId) {
  const overlay = document.getElementById('modal-overlay');
  overlay.classList.remove('hidden');
  overlay.innerHTML = `
    <div class="modal">
      <h2>備品を追加</h2>
      <label class="field-label">品名</label>
      <input id="misc-label" type="text" value="備品" />
      <label class="field-label">金額（円）</label>
      <input id="misc-price" type="number" min="0" step="1" placeholder="例：500" />
      <p id="misc-error" class="error-text hidden">金額を正しく入力してください</p>
      <div class="modal-actions">
        <button class="btn btn-secondary" id="misc-cancel">キャンセル</button>
        <button class="btn btn-primary" id="misc-add">追加</button>
      </div>
    </div>
  `;
  document.getElementById('misc-cancel').addEventListener('click', closeModal);
  document.getElementById('misc-add').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    if (btn.disabled) return; // 連打・二重追加を防止
    const label = document.getElementById('misc-label').value.trim() || '備品';
    const priceRaw = document.getElementById('misc-price').value;
    const price = Number(priceRaw);
    if (priceRaw === '' || Number.isNaN(price) || price < 0) {
      document.getElementById('misc-error').classList.remove('hidden');
      return;
    }
    btn.disabled = true;
    await addItem(ticketId, 'misc', label, price);
    closeModal();
  });
}

/**
 * 「明細を編集」モーダル：既存の注文明細1件の品名・金額を編集する
 */
function openEditItemModal(ticketId, itemId) {
  const ticket = appState.tickets[ticketId];
  const item = ticket ? ticket.items.find((i) => i.itemId === itemId) : null;
  if (!item) return;

  const overlay = document.getElementById('modal-overlay');
  overlay.classList.remove('hidden');
  overlay.innerHTML = `
    <div class="modal">
      <h2>明細を編集</h2>
      <label class="field-label">品名</label>
      <input id="edit-item-label" type="text" value="${escapeHtml(item.label)}" />
      <label class="field-label">金額（円）</label>
      <input id="edit-item-price" type="number" min="0" step="1" value="${item.price}" />
      <p id="edit-item-error" class="error-text hidden">金額を正しく入力してください</p>
      <div class="modal-actions">
        <button class="btn btn-secondary" id="edit-item-cancel">キャンセル</button>
        <button class="btn btn-primary" id="edit-item-save">保存</button>
      </div>
    </div>
  `;
  document.getElementById('edit-item-cancel').addEventListener('click', closeModal);
  document.getElementById('edit-item-save').addEventListener('click', async () => {
    const label = document.getElementById('edit-item-label').value.trim() || item.label;
    const priceRaw = document.getElementById('edit-item-price').value;
    const price = Number(priceRaw);
    if (priceRaw === '' || Number.isNaN(price) || price < 0) {
      document.getElementById('edit-item-error').classList.remove('hidden');
      return;
    }
    await updateItem(ticketId, itemId, label, price);
    closeModal();
  });
}

function openCheckoutModal(ticketId) {
  const ticket = appState.tickets[ticketId];
  if (!ticket) return;
  const now = new Date();
  const actualPlayMinutes = computeActualPlayMinutes(ticket, now);
  const start = new Date(ticket.startTime);
  const feeResult = BilliardFee.calculateFee({
    actualPlayMinutes,
    memberType: ticket.memberType,
    startTime: start,
    endTime: now,
    settings: appState.settings,
  });
  const { drinkTotal, foodTotal, miscTotal, itemsTotal } = computeItemsTotal(ticket);
  const totalAmount = feeResult.finalAmount + itemsTotal;

  const overlay = document.getElementById('modal-overlay');
  overlay.classList.remove('hidden');

  const renderSplit = (splitCount) => {
    if (splitCount <= 1) return '';
    const perPerson = Math.ceil(totalAmount / splitCount / 10) * 10; // 10円単位で切り上げ
    return `<p class="split-result">${splitCount}人で割る場合：1人あたり ${formatYen(perPerson)}</p>`;
  };

  overlay.innerHTML = `
    <div class="modal">
      <h2>会計確認：${escapeHtml(ticket.customerName)}様（${TABLE_LABELS[ticket.tableId]}）</h2>
      <table class="checkout-table">
        <tr><td>実プレイ時間</td><td>${formatMinutes(actualPlayMinutes)}</td></tr>
        <tr><td>遊技料金</td><td>${formatYen(feeResult.finalAmount)}（${feeTypeLabel(feeResult.chosen)}）</td></tr>
        <tr><td>ドリンク</td><td>${formatYen(drinkTotal)}</td></tr>
        <tr><td>フード</td><td>${formatYen(foodTotal)}</td></tr>
        <tr><td>備品</td><td>${formatYen(miscTotal)}</td></tr>
        <tr class="total-row"><td>合計</td><td>${formatYen(totalAmount)}</td></tr>
      </table>

      <div class="split-buttons">
        ${SPLIT_OPTIONS.map(
          (n) => `<button class="btn btn-small" data-split="${n}">${n === 1 ? '割り勘なし' : `${n}人`}</button>`
        ).join('')}
      </div>
      <div id="split-result-area"></div>

      <div class="modal-actions">
        <button class="btn btn-secondary" id="checkout-cancel">キャンセル</button>
        <button class="btn btn-primary" id="checkout-confirm">会計確定</button>
      </div>
    </div>
  `;

  let currentSplit = ticket.partySize > 1 ? ticket.partySize : 1;
  document.getElementById('split-result-area').innerHTML = renderSplit(currentSplit);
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
    confirmCheckout(ticketId, currentSplit);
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
  const [settingsRec, tickets, sales, customers] = await Promise.all([
    BilliardDB.get('settings', 'config'),
    BilliardDB.getAll('tickets'),
    BilliardDB.getAll('sales'),
    BilliardDB.getAll('customers'),
  ]);
  const backup = {
    exportedAt: new Date().toISOString(),
    schemaVersion: 2,
    settings: settingsRec ? settingsRec.value : null,
    tickets,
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
    if (Array.isArray(data.tickets)) await BilliardDB.replaceAll('tickets', data.tickets);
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
  renderTableSummary();
  renderTicketList();
  renderTodaySummary();
}

/**
 * テーブルごとの現在の伝票数を、上部のサマリーバーに表示する
 */
function renderTableSummary() {
  const counts = countTicketsByTable();
  const el = document.getElementById('table-summary');
  if (!el) return;
  el.innerHTML = TABLE_IDS.map((id) => {
    const n = counts[id];
    const cls = n === 0 ? 'table-badge empty' : 'table-badge busy';
    return `<span class="${cls}">${TABLE_LABELS[id]}：${n === 0 ? '空き' : `${n}組`}</span>`;
  }).join('');
}

function renderTicketList() {
  const now = new Date();
  const grid = document.getElementById('ticket-grid');
  if (!grid) return;

  const tickets = Object.values(appState.tickets).sort((a, b) => {
    if (a.tableId !== b.tableId) return a.tableId.localeCompare(b.tableId);
    return new Date(a.startTime) - new Date(b.startTime);
  });

  if (tickets.length === 0) {
    grid.innerHTML = `<p class="empty-state">現在、開いている伝票はありません。「＋ 新規受付」から受付してください。</p>`;
    return;
  }

  // 1件の伝票データが壊れていても（不正なmemberType等）、
  // 他の正常な伝票の表示まで巻き添えで止まらないよう、1件ずつ防御的に描画する
  grid.innerHTML = tickets
    .map((ticket) => {
      try {
        return renderTicketCard(ticket, now);
      } catch (err) {
        console.error(`伝票の表示に失敗しました（ticketId: ${ticket.ticketId}）`, err);
        return `
          <div class="table-card error-card">
            <h3>⚠️ 表示エラー</h3>
            <p class="status-text">この伝票のデータに問題があります（ID: ${escapeHtml(ticket.ticketId)}）</p>
            <p class="hint-text">設定画面からJSONバックアップを確認するか、サポートにご連絡ください。</p>
          </div>
        `;
      }
    })
    .join('');

  tickets.forEach((ticket) => {
    const cardEl = document.getElementById(`card-${ticket.ticketId}`);
    if (!cardEl) return;

    cardEl.querySelectorAll('[data-drink]').forEach((btn) => {
      btn.addEventListener('click', () => addItem(ticket.ticketId, 'drink', `ドリンク(${btn.dataset.drink}円)`, Number(btn.dataset.drink)));
    });
    const foodBtn = cardEl.querySelector('[data-food]');
    if (foodBtn) {
      foodBtn.addEventListener('click', () =>
        addItem(ticket.ticketId, 'food', `フード(${foodBtn.dataset.food}円)`, Number(foodBtn.dataset.food))
      );
    }
    const miscBtn = cardEl.querySelector('.btn-add-misc');
    if (miscBtn) miscBtn.addEventListener('click', () => openMiscItemModal(ticket.ticketId));

    cardEl.querySelectorAll('.item-edit').forEach((btn) => {
      btn.addEventListener('click', () => openEditItemModal(ticket.ticketId, btn.dataset.itemId));
    });
    cardEl.querySelectorAll('.item-remove').forEach((btn) => {
      btn.addEventListener('click', () => removeItem(ticket.ticketId, btn.dataset.itemId));
    });

    const tableSelect = cardEl.querySelector('.table-select');
    if (tableSelect) {
      tableSelect.addEventListener('change', (e) => reassignTable(ticket.ticketId, e.target.value));
    }

    const pauseBtn = cardEl.querySelector('.btn-pause');
    if (pauseBtn) {
      pauseBtn.addEventListener('click', (e) => {
        const btn = e.currentTarget;
        if (btn.disabled) return; // 連打防止
        btn.disabled = true;
        togglePause(ticket.ticketId).finally(() => {
          btn.disabled = false;
        });
      });
    }
    const endBtn = cardEl.querySelector('.btn-end');
    if (endBtn) endBtn.addEventListener('click', () => endTicketPrompt(ticket.ticketId));
  });
}

function renderTicketCard(ticket, now) {
  const s = appState.settings;
  const actualPlayMinutes = computeActualPlayMinutes(ticket, now);
  const currentFee = computeCurrentPlayFee(ticket, now);
  const { itemsTotal } = computeItemsTotal(ticket);
  const totalSoFar = currentFee + itemsTotal;
  const statusClass = ticket.status === 'paused' ? 'paused' : 'active';
  const statusLabel = ticket.status === 'paused' ? '一時離席中' : 'プレイ中';

  const itemsHtml =
    ticket.items.length === 0
      ? `<p class="no-items">注文はまだありません</p>`
      : ticket.items
          .map(
            (item) => `
        <div class="item-row">
          <span class="item-label">${escapeHtml(item.label)}</span>
          <span class="item-price">${formatYen(item.price)}</span>
          <button class="item-edit" data-item-id="${item.itemId}">編集</button>
          <button class="item-remove" data-item-id="${item.itemId}">取消</button>
        </div>
      `
          )
          .join('');

  return `
    <div class="table-card ${statusClass}" id="card-${ticket.ticketId}">
      <div class="card-top-row">
        <h3>${escapeHtml(ticket.customerName)} 様（${MEMBER_TYPE_LABELS[ticket.memberType]}・${ticket.partySize}名）</h3>
        <select class="table-select">
          ${TABLE_IDS.map((id) => `<option value="${id}" ${id === ticket.tableId ? 'selected' : ''}>${TABLE_LABELS[id]}</option>`).join('')}
        </select>
      </div>
      <p class="status-text">${statusLabel}</p>
      <p class="start-time">開始 ${formatTime(ticket.startTime)}</p>
      <p class="elapsed-time">経過 ${formatMinutes(actualPlayMinutes)}</p>
      <p class="current-fee">現在の目安：${formatYen(totalSoFar)}
        <span class="sub-fee">（プレイ ${formatYen(currentFee)} ／ 注文 ${formatYen(itemsTotal)}）</span>
      </p>

      <div class="items-list">
        ${itemsHtml}
      </div>

      <div class="extras-row">
        ${s.drinkPrices.map((p) => `<button class="btn btn-small" data-drink="${p}">D ${p}円</button>`).join('')}
        <button class="btn btn-small" data-food="${s.foodPrice}">F ${s.foodPrice}円</button>
        <button class="btn btn-small btn-add-misc">＋備品</button>
      </div>

      <div class="control-row">
        <button class="btn btn-warn btn-pause">${ticket.status === 'paused' ? '再開' : '一時離席'}</button>
        <button class="btn btn-danger btn-end">終了</button>
      </div>
    </div>
  `;
}

// ----------------------------------------------------------
// セクション9：ヘッダー操作（新規受付・設定ボタン）
// ----------------------------------------------------------
function bindHeaderEvents() {
  document.getElementById('settings-btn').addEventListener('click', () => {
    openPinModal(openSettingsModal);
  });
  document.getElementById('new-reception-btn').addEventListener('click', () => {
    openReceptionModal();
  });
}

// ----------------------------------------------------------
// セクション10：起動
// ----------------------------------------------------------
window.addEventListener('DOMContentLoaded', () => {
  bindHeaderEvents();
  // __appReadyPromise は自動テストが初期化完了を安全に待つためのフック。
  // 本番動作には影響しない（initApp()を二重に呼び出すことを防ぐためのもの）。
  window.__appReadyPromise = initApp();
});

// デバッグ・動作確認用に内部状態を window 経由でも参照できるようにする
// （const/let のトップレベル変数は window の直接プロパティにはならないため）
window.appState = appState;
window.computeActualPlayMinutes = computeActualPlayMinutes;
window.computeItemsTotal = computeItemsTotal;
window.computeCurrentPlayFee = computeCurrentPlayFee;
window.countTicketsByTable = countTicketsByTable;
