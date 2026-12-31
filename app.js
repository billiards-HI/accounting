/**
 * ==========================================================
 * ビリヤード＆ダーツ 会計システム - メインロジック (v3: お客様ごとの料金)
 * ==========================================================
 * 依存: feeCalculator.js (window.BilliardFee), db.js (window.BilliardDB)
 *
 * 考え方
 *  - 伝票（ticket）は「1人」または「1グループ」の会計のまとまり
 *  - 料金は伝票の中の「参加者（participant）1人ずつ」に計算する
 *    （タイマー・離席・終了も1人ずつ）
 *  - 台（テーブル／ダーツ）は目印のタグ。移動しても料金は変わらない
 *  - 会計は、伝票の全員まとめても、選んだ人だけでもできる
 * ==========================================================
 */

'use strict';

// ----------------------------------------------------------
// 1. 定数・状態
// ----------------------------------------------------------
// 台の数を増減するときは、ここを書き換える
const TABLE_LABELS = {
  table_1: 'ビリヤード1番',
  table_2: 'ビリヤード2番',
  table_3: 'ビリヤード3番',
  table_4: 'ビリヤード4番',
  darts_1: 'ダーツ1番',
  darts_2: 'ダーツ2番',
  other: '移動中・その他',
};
const TABLE_IDS = Object.keys(TABLE_LABELS);
const MEMBER_TYPE_LABELS = { member: '会員', student: '学生', general: '一般' };
const DRINK_NAMES = ['ビンコーラ', 'ジュース', 'お茶・水', 'その他ドリンク'];
const KIND_LABELS = { drink: 'ドリンク', food: 'フード', misc: '備品' };

const appState = { settings: null, tickets: {} };
/** 画面だけの状態：伝票ごとの「次の注文は誰の分か」 */
const orderOwner = {};

// ----------------------------------------------------------
// 2. 汎用ヘルパー
// ----------------------------------------------------------
function generateId(prefix) {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

function escapeHtml(str) {
  return String(str == null ? '' : str).replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])
  );
}

const formatYen = (amount) => `¥${amount.toLocaleString('ja-JP')}`;

function formatMinutes(totalMinutes) {
  const m = Math.floor(totalMinutes);
  const h = Math.floor(m / 60);
  return h > 0 ? `${h}時間${m % 60}分` : `${m}分`;
}

const formatTime = (iso) => new Date(iso).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' });

/** 営業日（YYYY-MM-DD）。dayChangeHour より前の会計は前日の売上にする */
function businessDay(date) {
  const d = new Date(new Date(date).getTime() - appState.settings.dayChangeHour * 3600000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// ----------------------------------------------------------
// 3. データの形
// ----------------------------------------------------------
function createParticipant(memberType, name, fallbackName, startTime) {
  const trimmed = (name || '').trim();
  return {
    participantId: generateId('p'),
    name: trimmed || fallbackName,
    named: Boolean(trimmed), // 名前を入力した人だけ顧客履歴に残す
    memberType,
    startTime,
    endTime: null,
    pauseLogs: [],
    currentPauseStart: null,
  };
}

/** 「学生1」「学生2」のような仮の名前を、伝票内で重ならないように作る */
function nextAutoName(memberType, participants) {
  const label = MEMBER_TYPE_LABELS[memberType] || '客';
  const used = new Set(participants.map((p) => p.name));
  let n = 1;
  while (used.has(`${label}${n}`)) n += 1;
  return `${label}${n}`;
}

/**
 * 受付の入力行 [{memberType, names:[...]}] から参加者を作る。
 * names の要素数がその区分の人数。
 */
function buildParticipants(rows, existing = []) {
  const start = new Date().toISOString();
  const list = [...existing];
  rows.forEach((row) => {
    row.names.forEach((name) => {
      list.push(createParticipant(row.memberType, name, nextAutoName(row.memberType, list), start));
    });
  });
  return list.slice(existing.length);
}

function defaultTitle(participants) {
  const named = participants.find((p) => p.named);
  if (named) return participants.length > 1 ? `${named.name}様グループ` : `${named.name}様`;
  return Object.keys(MEMBER_TYPE_LABELS)
    .map((type) => [type, participants.filter((p) => p.memberType === type).length])
    .filter(([, n]) => n > 0)
    .map(([type, n]) => `${MEMBER_TYPE_LABELS[type]}${n}名`)
    .join('・');
}

/** 旧形式（1伝票＝1料金）の伝票を、人数分の参加者を持つ形に変換する */
function migrateTicket(old) {
  if (Array.isArray(old.participants)) return old;
  const size = old.partySize > 0 ? old.partySize : 1;
  const realName = old.customerName && old.customerName !== '一見様' ? old.customerName : '';
  const participants = [];
  for (let i = 0; i < size; i++) {
    const p = createParticipant(
      old.memberType,
      i === 0 ? realName : '',
      nextAutoName(old.memberType, participants),
      old.startTime
    );
    p.pauseLogs = (old.pauseLogs || []).map((l) => ({ ...l }));
    p.currentPauseStart = old.status === 'paused' ? old.currentPauseStart : null;
    participants.push(p);
  }
  return {
    ticketId: old.ticketId,
    title: realName ? `${realName}様` : defaultTitle(participants),
    tableId: old.tableId || 'other',
    createdAt: old.startTime,
    participants,
    items: (old.items || []).map((i) => ({ ...i, qty: i.qty || 1, ownerId: null })),
    paidCount: 0,
  };
}

// ----------------------------------------------------------
// 4. 料金計算
// ----------------------------------------------------------
function calculateParticipantFee(participant, now = new Date()) {
  const usage = BilliardFee.computeUsage(participant, now, appState.settings);
  const fee = BilliardFee.calculateFee({
    ...usage,
    memberType: participant.memberType,
    settings: appState.settings,
  });
  return { minutes: usage.playMinutes, fee: fee.finalAmount, chosen: fee.chosen, label: fee.label };
}

function computeItemsTotal(items) {
  const totals = { drink: 0, food: 0, misc: 0 };
  items.forEach((i) => {
    totals[i.kind in totals ? i.kind : 'misc'] += i.price * (i.qty || 1);
  });
  return {
    drinkTotal: totals.drink,
    foodTotal: totals.food,
    miscTotal: totals.misc,
    itemsTotal: totals.drink + totals.food + totals.misc,
  };
}

function computeTicket(ticket, now = new Date()) {
  const people = ticket.participants.map((p) => ({ p, ...calculateParticipantFee(p, now) }));
  const playTotal = people.reduce((sum, x) => sum + x.fee, 0);
  const { itemsTotal } = computeItemsTotal(ticket.items);
  return { people, playTotal, itemsTotal, total: playTotal + itemsTotal };
}

/** 「〇〇さん（会員）¥600」「学生 ¥600 × 4名」の形にまとめる */
function breakdownLines(people) {
  const lines = new Map();
  people.forEach(({ p, fee }) => {
    const type = MEMBER_TYPE_LABELS[p.memberType];
    const key = p.named ? p.participantId : `${p.memberType}_${fee}`;
    const line = lines.get(key) || { label: p.named ? `${p.name}さん（${type}）` : type, fee, count: 0 };
    line.count += 1;
    lines.set(key, line);
  });
  return [...lines.values()];
}

function breakdownHtml(people) {
  return breakdownLines(people)
    .map((l) =>
      l.count > 1
        ? `<li><span>${escapeHtml(l.label)} ${l.count}名</span><span>${formatYen(l.fee)}×${l.count}＝${formatYen(l.fee * l.count)}</span></li>`
        : `<li><span>${escapeHtml(l.label)}</span><span>${formatYen(l.fee)}</span></li>`
    )
    .join('');
}

// ----------------------------------------------------------
// 5. 伝票の操作
// ----------------------------------------------------------
/** 同じ端末で開いている他の画面へ「内容が変わった」と知らせる */
const channel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('billiard-ops') : null;
const notifyOthers = () => channel && channel.postMessage('changed');

/** 保存されている内容を読み直す。変わっていない伝票はそのまま使う */
async function reloadFromDb() {
  const saved = await BilliardDB.get('settings', 'config');
  if (saved) appState.settings = { ...appState.settings, ...saved.value };
  const next = {};
  for (const stored of await BilliardDB.getAll('tickets')) {
    const current = appState.tickets[stored.ticketId];
    next[stored.ticketId] = current && (current.rev || 0) === (stored.rev || 0) ? current : migrateTicket(stored);
  }
  appState.tickets = next;
  // 開いている画面の伝票が他で変わっていたら、古い内容のまま操作させない
  const open = document.querySelector('.modal[data-bound]');
  if (open) {
    const t = next[open.dataset.bound];
    if (!t || String(t.rev || 0) !== open.dataset.rev) closeModal();
  }
  renderAll();
}

function bindModal(modal, ticket) {
  modal.dataset.bound = ticket.ticketId;
  modal.dataset.rev = ticket.rev || 0;
}

async function saveTicket(ticket) {
  const rev = ticket.rev || 0;
  ticket.rev = rev + 1; // 連打しても順番に保存できるよう、先に版番号を進める
  const value = JSON.parse(JSON.stringify(ticket));
  try {
    await BilliardDB.commit([{ store: 'tickets', type: 'put', value }], {
      store: 'tickets',
      key: ticket.ticketId,
      rev,
    });
  } catch (err) {
    // 保存できなかった変更は画面に残さない
    delete appState.tickets[ticket.ticketId];
    await reloadFromDb();
    throw err;
  }
  renderAll();
  notifyOthers();
}

async function createTicket(tableId, title, rows) {
  const participants = buildParticipants(rows);
  const ticket = {
    ticketId: generateId('ticket'),
    title: (title || '').trim() || defaultTitle(participants),
    tableId,
    createdAt: new Date().toISOString(),
    participants,
    items: [],
    paidCount: 0,
    rev: 0,
  };
  await BilliardDB.put('tickets', ticket);
  appState.tickets[ticket.ticketId] = ticket;
  renderAll();
  notifyOthers();
  return ticket;
}

function pausePerson(p, nowIso) {
  if (!p.endTime && !p.currentPauseStart) p.currentPauseStart = nowIso;
}

function resumePerson(p, nowIso) {
  if (p.endTime || !p.currentPauseStart) return;
  p.pauseLogs.push({ start: p.currentPauseStart, end: nowIso });
  p.currentPauseStart = null;
}

/** 利用終了（離席中なら、離席区間を閉じてから終了時刻を記録） */
function finishPerson(p, nowIso) {
  if (p.endTime) return;
  resumePerson(p, nowIso);
  p.endTime = nowIso;
}

async function addItem(ticketId, kind, label, price, ownerId = null) {
  const ticket = appState.tickets[ticketId];
  if (!ticket) return;
  const same = ticket.items.find(
    (i) => i.kind === kind && i.label === label && i.price === price && i.ownerId === ownerId
  );
  if (same) same.qty += 1;
  else ticket.items.push({ itemId: generateId('item'), kind, label, price, qty: 1, ownerId });
  await saveTicket(ticket);
}

async function changeItemQty(ticketId, itemId, delta) {
  const ticket = appState.tickets[ticketId];
  const item = ticket && ticket.items.find((i) => i.itemId === itemId);
  if (!item) return;
  if (item.qty + delta <= 0) return removeItem(ticketId, itemId);
  item.qty += delta;
  await saveTicket(ticket);
}

async function removeItem(ticketId, itemId) {
  const ticket = appState.tickets[ticketId];
  const target = ticket && ticket.items.find((i) => i.itemId === itemId);
  if (!target) return;
  if (!confirm(`「${target.label}（${formatYen(target.price)} × ${target.qty}）」を取り消しますか？`)) return;
  ticket.items = ticket.items.filter((i) => i.itemId !== itemId);
  await saveTicket(ticket);
}

async function removeParticipant(ticketId, participantId) {
  const ticket = appState.tickets[ticketId];
  const person = ticket && ticket.participants.find((p) => p.participantId === participantId);
  if (!person) return;
  if (ticket.participants.length === 1) {
    alert('最後の1人は削除できません。受付の間違いは「伝票を取消」を使ってください。');
    return;
  }
  if (!confirm(`${person.name} を料金なしで伝票から外しますか？\n（受付の間違い用です。帰るお客様は「終了」か「会計」を使ってください）`)) return;
  ticket.participants = ticket.participants.filter((p) => p.participantId !== participantId);
  ticket.items.forEach((i) => {
    if (i.ownerId === participantId) i.ownerId = null;
  });
  await saveTicket(ticket);
}

async function cancelTicket(ticketId) {
  const ticket = appState.tickets[ticketId];
  if (!ticket) return;
  if (!confirm(`伝票「${ticket.title}」を取り消しますか？\n料金・注文は売上に記録されません。`)) return;
  try {
    await BilliardDB.commit([{ store: 'tickets', type: 'delete', value: ticketId }], {
      store: 'tickets',
      key: ticketId,
      rev: ticket.rev || 0,
    });
    delete appState.tickets[ticketId];
    notifyOthers();
  } finally {
    await reloadFromDb();
  }
}

/**
 * 会計の内容を作る（画面表示と確定で同じ結果を使う）
 * @param {object} ticket
 * @param {Set<string>} selected    会計する参加者ID
 * @param {boolean} includeShared   一部の人だけの会計に、共通の注文を含めるか
 */
function buildBill(ticket, selected, includeShared, now) {
  const all = computeTicket(ticket, now);
  const people = all.people.filter((x) => selected.has(x.p.participantId));
  const everyone = people.length === ticket.participants.length;
  const items = ticket.items.filter(
    (i) => everyone || selected.has(i.ownerId) || (includeShared && !i.ownerId)
  );
  const playFee = people.reduce((sum, x) => sum + x.fee, 0);
  const totals = computeItemsTotal(items);
  return { rev: ticket.rev || 0, people, everyone, items, playFee, ...totals, totalAmount: playFee + totals.itemsTotal, now };
}

/** 会計確定。売上記録と伝票の更新は1つのトランザクションで行う */
async function confirmCheckout(ticketId, bill, splitCount) {
  const ticket = appState.tickets[ticketId];
  if (!ticket || bill.people.length === 0) return;
  const nowIso = bill.now.toISOString();
  const paidIds = new Set(bill.people.map((x) => x.p.participantId));
  const paidItemIds = new Set(bill.items.map((i) => i.itemId));

  const participants = bill.people.map(({ p, minutes, fee, chosen, label }) => {
    const copy = { ...p, pauseLogs: [...p.pauseLogs] };
    finishPerson(copy, nowIso);
    return { ...copy, actualPlayMinutes: Math.floor(minutes), playFee: fee, feeType: chosen, feeLabel: label };
  });

  const sale = {
    sessionId: generateId('session'),
    ticketId,
    tableId: ticket.tableId,
    customerName: ticket.title,
    partySize: participants.length,
    participants,
    startTime: participants.map((p) => p.startTime).sort()[0],
    endTime: nowIso,
    items: bill.items.map((i) => ({ ...i })),
    playFee: bill.playFee,
    drinkTotal: bill.drinkTotal,
    foodTotal: bill.foodTotal,
    miscTotal: bill.miscTotal,
    itemsTotal: bill.itemsTotal,
    totalAmount: bill.totalAmount,
    splitCount,
    dateKey: businessDay(nowIso),
  };

  const rest = {
    ...ticket,
    participants: ticket.participants.filter((p) => !paidIds.has(p.participantId)),
    items: ticket.items.filter((i) => !paidItemIds.has(i.itemId)),
    paidCount: (ticket.paidCount || 0) + participants.length,
    rev: bill.rev + 1,
  };
  // 会計済みの人に紐づく注文が残ることはないが、念のため共通扱いにする
  rest.items = rest.items.map((i) => (paidIds.has(i.ownerId) ? { ...i, ownerId: null } : i));
  const closed = rest.participants.length === 0;

  const ops = [
    { store: 'sales', type: 'put', value: sale },
    closed
      ? { store: 'tickets', type: 'delete', value: ticketId }
      : { store: 'tickets', type: 'put', value: rest },
  ];
  ops.push(...(await customerUpdates(sale)));
  await BilliardDB.commit(ops, { store: 'tickets', key: ticketId, rev: bill.rev });

  if (closed) delete appState.tickets[ticketId];
  else appState.tickets[ticketId] = rest;
  notifyOthers();
}

/** 名前を入力した人の来店記録。共通の注文は、1人だけの会計のときのみ加算する */
async function customerUpdates(sale) {
  const records = new Map();
  for (const p of sale.participants) {
    if (!p.named || p.name === '一見様') continue;
    const own = sale.participants.length === 1 ? sale.items : sale.items.filter((i) => i.ownerId === p.participantId);
    const record = records.get(p.name) ||
      (await BilliardDB.get('customers', p.name)) || {
        customerId: p.name,
        name: p.name,
        visitCount: 0,
        totalSpent: 0,
        firstVisit: sale.endTime,
      };
    record.visitCount += 1;
    record.totalSpent += p.playFee + computeItemsTotal(own).itemsTotal;
    record.lastVisit = sale.endTime;
    records.set(p.name, record);
  }
  return [...records.values()].map((value) => ({ store: 'customers', type: 'put', value }));
}

// ----------------------------------------------------------
// 6. モーダル
// ----------------------------------------------------------
function openModal(html, wide = false) {
  const overlay = document.getElementById('modal-overlay');
  overlay.classList.remove('hidden');
  overlay.innerHTML = `<div class="modal${wide ? ' modal-wide' : ''}">${html}</div>`;
  return overlay.firstElementChild;
}

function closeModal() {
  const overlay = document.getElementById('modal-overlay');
  overlay.classList.add('hidden');
  overlay.innerHTML = '';
}

const typeOptions = (selected) =>
  Object.entries(MEMBER_TYPE_LABELS)
    .map(([v, l]) => `<option value="${v}" ${v === selected ? 'selected' : ''}>${l}</option>`)
    .join('');

const tableOptions = (selected) =>
  TABLE_IDS.map((id) => `<option value="${id}" ${id === selected ? 'selected' : ''}>${TABLE_LABELS[id]}</option>`).join('');

/** 二重送信を防いでボタンに処理を割り当てる */
function onceClick(button, handler) {
  button.addEventListener('click', async () => {
    if (button.disabled) return;
    button.disabled = true;
    try {
      const done = await handler();
      if (done === false) button.disabled = false;
    } catch (err) {
      console.error(err);
      closeModal();
      alert(`保存に失敗しました：${err.message}`);
      await reloadFromDb();
    }
  });
}

/** 「区分・人数・名前」の入力行。受付と人の追加で共通 */
function setupEntryRows(container, addButton) {
  const addRow = () => {
    const row = document.createElement('div');
    row.className = 'entry-row';
    row.innerHTML = `
      <div class="entry-top">
        <label>区分 <select class="entry-type">${typeOptions('member')}</select></label>
        <label>人数 <input class="entry-count" type="number" inputmode="numeric" value="1" min="1" max="50" /></label>
        <button type="button" class="mini danger entry-remove">行を削除</button>
      </div>
      <div class="entry-names"></div>`;
    const names = row.querySelector('.entry-names');
    const count = row.querySelector('.entry-count');
    const syncNames = () => {
      const n = Math.min(50, Math.max(0, Math.floor(Number(count.value) || 0)));
      if (n === 0) return; // 入力途中は、入力済みの名前を消さない
      while (names.children.length > n) names.lastElementChild.remove();
      while (names.children.length < n) {
        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'entry-name';
        input.setAttribute('list', 'customer-list');
        input.placeholder = `お名前${names.children.length + 1}（任意）`;
        names.appendChild(input);
      }
    };
    count.addEventListener('input', syncNames);
    row.querySelector('.entry-remove').addEventListener('click', () => {
      if (container.children.length > 1) row.remove();
    });
    syncNames();
    container.appendChild(row);
  };
  addButton.addEventListener('click', addRow);
  addRow();
  return () =>
    [...container.children].map((row) => ({
      memberType: row.querySelector('.entry-type').value,
      names: [...row.querySelectorAll('.entry-name')].map((i) => i.value),
    }));
}

const entryFormHtml = (customers) => `
  <datalist id="customer-list">
    ${customers.map((c) => `<option value="${escapeHtml(c.name)}"></option>`).join('')}
  </datalist>
  <div id="entry-rows"></div>
  <button type="button" class="mini" id="entry-add">＋ 別の区分の人を追加</button>`;

async function openReceptionModal() {
  const customers = await BilliardDB.getAll('customers');
  const counts = countTicketsByTable();
  const defaultTable = TABLE_IDS.filter((id) => id !== 'other').sort((a, b) => counts[a] - counts[b])[0];
  const modal = openModal(
    `<h2>新規受付</h2>
    <label class="field-label">伝票名・グループ名（空欄なら自動）</label>
    <input id="recep-title" type="text" />
    <label class="field-label">最初の台（料金には影響しません）</label>
    <select id="recep-table">${tableOptions(defaultTable)}</select>
    <label class="field-label">お客様</label>
    ${entryFormHtml(customers)}
    <div class="modal-actions">
      <button class="btn btn-secondary" id="recep-cancel">キャンセル</button>
      <button class="btn btn-primary" id="recep-start">開始</button>
    </div>`,
    true
  );
  const readRows = setupEntryRows(modal.querySelector('#entry-rows'), modal.querySelector('#entry-add'));
  modal.querySelector('#recep-cancel').addEventListener('click', closeModal);
  onceClick(modal.querySelector('#recep-start'), async () => {
    await createTicket(
      modal.querySelector('#recep-table').value,
      modal.querySelector('#recep-title').value,
      readRows()
    );
    closeModal();
  });
}

async function openAddPeopleModal(ticketId) {
  const customers = await BilliardDB.getAll('customers');
  const ticket = appState.tickets[ticketId];
  if (!ticket) return;
  const modal = openModal(
    `<h2>人を追加：${escapeHtml(ticket.title)}</h2>
    <p class="hint-text">追加した人の料金は、いまから計算します。</p>
    ${entryFormHtml(customers)}
    <div class="modal-actions">
      <button class="btn btn-secondary" id="add-cancel">キャンセル</button>
      <button class="btn btn-primary" id="add-save">追加して開始</button>
    </div>`,
    true
  );
  bindModal(modal, ticket);
  const readRows = setupEntryRows(modal.querySelector('#entry-rows'), modal.querySelector('#entry-add'));
  modal.querySelector('#add-cancel').addEventListener('click', closeModal);
  onceClick(modal.querySelector('#add-save'), async () => {
    ticket.participants.push(...buildParticipants(readRows(), ticket.participants));
    await saveTicket(ticket);
    closeModal();
  });
}

function openEditPersonModal(ticketId, participantId) {
  const ticket = appState.tickets[ticketId];
  const p = ticket && ticket.participants.find((x) => x.participantId === participantId);
  if (!p) return;
  const modal = openModal(`
    <h2>お客様の情報を編集</h2>
    <label class="field-label">お名前</label>
    <input id="person-name" type="text" value="${escapeHtml(p.name)}" />
    <label class="field-label">区分</label>
    <select id="person-type">${typeOptions(p.memberType)}</select>
    <div class="modal-actions">
      <button class="btn btn-secondary" id="person-cancel">キャンセル</button>
      <button class="btn btn-primary" id="person-save">保存</button>
    </div>`);
  bindModal(modal, ticket);
  modal.querySelector('#person-cancel').addEventListener('click', closeModal);
  onceClick(modal.querySelector('#person-save'), async () => {
    const name = modal.querySelector('#person-name').value.trim();
    if (name && name !== p.name) {
      p.name = name;
      p.named = true;
    }
    p.memberType = modal.querySelector('#person-type').value;
    await saveTicket(ticket);
    closeModal();
  });
}

/** 次の注文の「誰の分」。会計済み・削除済みの人が選ばれていたら共通に戻す */
function currentOwner(ticket) {
  const id = orderOwner[ticket.ticketId];
  return ticket.participants.some((p) => p.participantId === id) ? id : null;
}

function ownerOptions(ticket, selected) {
  return `<option value="">グループ共通</option>${ticket.participants
    .map(
      (p) =>
        `<option value="${p.participantId}" ${p.participantId === selected ? 'selected' : ''}>${escapeHtml(p.name)}の分</option>`
    )
    .join('')}`;
}

function openMiscItemModal(ticketId) {
  const modal = openModal(`
    <h2>備品・その他を追加</h2>
    <label class="field-label">品名</label>
    <input id="misc-label" type="text" value="備品" />
    <label class="field-label">金額（円）</label>
    <input id="misc-price" type="number" min="0" step="1" placeholder="例：500" />
    <p id="misc-error" class="error-text hidden">金額を正しく入力してください</p>
    <div class="modal-actions">
      <button class="btn btn-secondary" id="misc-cancel">キャンセル</button>
      <button class="btn btn-primary" id="misc-add">追加</button>
    </div>`);
  modal.querySelector('#misc-cancel').addEventListener('click', closeModal);
  onceClick(modal.querySelector('#misc-add'), async () => {
    const label = modal.querySelector('#misc-label').value.trim() || '備品';
    const raw = modal.querySelector('#misc-price').value;
    const price = Number(raw);
    if (raw === '' || !(price >= 0)) {
      modal.querySelector('#misc-error').classList.remove('hidden');
      return false;
    }
    await addItem(ticketId, 'misc', label, price, currentOwner(appState.tickets[ticketId]));
    closeModal();
  });
}

function openEditItemModal(ticketId, itemId) {
  const ticket = appState.tickets[ticketId];
  const item = ticket && ticket.items.find((i) => i.itemId === itemId);
  if (!item) return;
  const modal = openModal(`
    <h2>明細を編集</h2>
    <label class="field-label">品名</label>
    <input id="item-label" type="text" value="${escapeHtml(item.label)}" />
    <label class="field-label">単価（円）</label>
    <input id="item-price" type="number" min="0" step="1" value="${item.price}" />
    <label class="field-label">数量</label>
    <input id="item-qty" type="number" min="1" step="1" value="${item.qty}" />
    <label class="field-label">誰の分</label>
    <select id="item-owner">${ownerOptions(ticket, item.ownerId)}</select>
    <p id="item-error" class="error-text hidden">単価と数量を正しく入力してください</p>
    <div class="modal-actions">
      <button class="btn btn-secondary" id="item-cancel">キャンセル</button>
      <button class="btn btn-primary" id="item-save">保存</button>
    </div>`);
  bindModal(modal, ticket);
  modal.querySelector('#item-cancel').addEventListener('click', closeModal);
  onceClick(modal.querySelector('#item-save'), async () => {
    const raw = modal.querySelector('#item-price').value;
    const price = Number(raw);
    const qty = Number(modal.querySelector('#item-qty').value);
    if (raw === '' || !(price >= 0) || !Number.isInteger(qty) || qty < 1) {
      modal.querySelector('#item-error').classList.remove('hidden');
      return false;
    }
    Object.assign(item, {
      label: modal.querySelector('#item-label').value.trim() || item.label,
      price,
      qty,
      ownerId: modal.querySelector('#item-owner').value || null,
    });
    await saveTicket(ticket);
    closeModal();
  });
}

function openCheckoutModal(ticketId, onlyParticipantId, presetIds, presetShared = false) {
  const ticket = appState.tickets[ticketId];
  if (!ticket) return;
  const now = new Date(); // 画面に出した金額のまま確定するため、時刻を固定する
  const all = computeTicket(ticket, now);
  const selected = new Set(
    presetIds || (onlyParticipantId ? [onlyParticipantId] : ticket.participants.map((p) => p.participantId))
  );
  let includeShared = presetShared;
  let split = selected.size;
  let bill;

  const modal = openModal(
    `<h2>会計：${escapeHtml(ticket.title)}</h2>
    <p class="hint-text">会計する人にチェックを入れてください（1人ずつでも、まとめてでもできます）。</p>
    ${all.people
      .map(
        (x) => `
      <label class="check-row">
        <input type="checkbox" class="bill-person" value="${x.p.participantId}" ${selected.has(x.p.participantId) ? 'checked' : ''} />
        <span class="grow">${escapeHtml(x.p.name)}（${MEMBER_TYPE_LABELS[x.p.memberType]}）
          <span class="item-owner">${formatMinutes(x.minutes)}・${escapeHtml(x.label)}</span></span>
        <span class="amount">${formatYen(x.fee)}</span>
      </label>`
      )
      .join('')}
    <label class="check-row" id="shared-row">
      <input type="checkbox" id="bill-shared" ${includeShared ? 'checked' : ''} />
      <span class="grow">グループ共通の注文もこの会計に含める</span>
      <span class="amount">${formatYen(computeItemsTotal(ticket.items.filter((i) => !i.ownerId)).itemsTotal)}</span>
    </label>
    <div id="bill-detail"></div>
    <div class="split-buttons" id="split-buttons"></div>
    <div id="split-result-area"></div>
    <div class="modal-actions">
      <button class="btn btn-secondary" id="checkout-cancel">戻る</button>
      <button class="btn btn-primary" id="checkout-confirm">会計確定</button>
    </div>`,
    true
  );

  bindModal(modal, ticket);

  const renderSplit = () => {
    const choices = [...new Set([1, 2, 3, 4, 5, 6, bill.people.length])].filter((n) => n > 0).sort((a, b) => a - b);
    modal.querySelector('#split-buttons').innerHTML = choices
      .map(
        (n) =>
          `<button class="btn btn-small ${n === split ? 'selected' : ''}" data-split="${n}">${n === 1 ? '割り勘なし' : `${n}人`}</button>`
      )
      .join('');
    const each = Math.ceil(bill.totalAmount / split / 10) * 10;
    const surplus = each * split - bill.totalAmount;
    modal.querySelector('#split-result-area').innerHTML =
      split > 1
        ? `<p class="split-result">均等に割る場合（${split}人）：1人あたり ${formatYen(each)}（10円単位で切り上げ）${
            surplus > 0 ? `<br />全員分で ${formatYen(each * split)}。合計より ${formatYen(surplus)} 多いので、お釣りが出ます` : ''
          }</p>`
        : '';
  };

  const refresh = () => {
    bill = buildBill(ticket, selected, includeShared, now);
    split = bill.people.length || 1;
    modal.querySelector('#shared-row').classList.toggle(
      'hidden',
      bill.everyone || !ticket.items.some((i) => !i.ownerId)
    );
    modal.querySelector('#bill-detail').innerHTML = `
      <ul class="breakdown section-title">${breakdownHtml(bill.people)}</ul>
      <table class="checkout-table">
        <tr><td>遊技料金（${bill.people.length}名）</td><td>${formatYen(bill.playFee)}</td></tr>
        ${bill.items
          .map(
            (i) =>
              `<tr><td>${escapeHtml(i.label)} ${formatYen(i.price)}×${i.qty}</td><td>${formatYen(i.price * i.qty)}</td></tr>`
          )
          .join('')}
        <tr class="total-row"><td>合計</td><td>${formatYen(bill.totalAmount)}</td></tr>
      </table>`;
    modal.querySelector('#checkout-confirm').disabled = bill.people.length === 0;
    renderSplit();
  };

  modal.querySelectorAll('.bill-person').forEach((box) =>
    box.addEventListener('change', () => {
      if (box.checked) selected.add(box.value);
      else selected.delete(box.value);
      refresh();
    })
  );
  modal.querySelector('#bill-shared').addEventListener('change', (e) => {
    includeShared = e.target.checked;
    refresh();
  });
  modal.querySelector('#split-buttons').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-split]');
    if (!btn) return;
    split = Number(btn.dataset.split);
    renderSplit();
  });
  modal.querySelector('#checkout-cancel').addEventListener('click', closeModal);
  onceClick(modal.querySelector('#checkout-confirm'), async () => {
    // 会計画面を開いたまま時間が経ち、金額が変わった場合は、確定せずに出し直す
    const latest = buildBill(ticket, selected, includeShared, new Date());
    if (latest.totalAmount !== bill.totalAmount && latest.now - now > 3 * 60000) {
      alert('画面を開いてから時間が経ち、金額が変わりました。新しい金額を確認してください。');
      openCheckoutModal(ticketId, undefined, selected, includeShared);
      return;
    }
    await confirmCheckout(ticketId, bill, split);
    closeModal();
    renderAll();
  });
  refresh();
}

// ----------------------------------------------------------
// 7. 売上
// ----------------------------------------------------------
function summarizeSales(sales) {
  const sum = (key) => sales.reduce((total, s) => total + (s[key] || 0), 0);
  return {
    total: sum('totalAmount'),
    play: sum('playFee'),
    drink: sum('drinkTotal'),
    food: sum('foodTotal'),
    misc: sum('miscTotal'),
    people: sales.reduce((n, s) => n + (s.partySize || 1), 0),
    count: sales.length,
  };
}

async function salesOfDay(day) {
  const sales = await BilliardDB.getAll('sales');
  return sales.filter((s) => businessDay(s.endTime) === day).sort((a, b) => b.endTime.localeCompare(a.endTime));
}

async function renderTodaySummary() {
  const t = summarizeSales(await salesOfDay(businessDay(new Date())));
  document.getElementById('today-summary').innerHTML =
    `本日の売上：<strong>${formatYen(t.total)}</strong>（${t.count}会計・${t.people}名）`;
}

function saleHtml(s) {
  const people = (s.participants || []).map(
    (p) =>
      `<li>${escapeHtml(p.name)}（${MEMBER_TYPE_LABELS[p.memberType]}）${formatMinutes(p.actualPlayMinutes)} ${formatYen(p.playFee)}</li>`
  );
  // 改修前の売上は個人別の内訳が無いので、そのまま表示する
  if (!s.participants) people.push(`<li>遊技料金 ${formatYen(s.playFee || 0)}（${s.partySize || 1}名・改修前の記録）</li>`);
  const items = (s.items || []).map(
    (i) => `<li>${escapeHtml(i.label)} ×${i.qty || 1} ${formatYen(i.price * (i.qty || 1))}</li>`
  );
  return `
    <details class="sale">
      <summary><span>${formatTime(s.endTime)} ${escapeHtml(s.customerName)}</span><strong>${formatYen(s.totalAmount)}</strong></summary>
      <ul>${people.join('')}${items.join('')}</ul>
    </details>`;
}

function openSalesModal() {
  const modal = openModal(
    `<h2>売上</h2>
    <label class="field-label">営業日（${appState.settings.dayChangeHour}時で切り替え）</label>
    <input type="date" id="sales-date" value="${businessDay(new Date())}" />
    <div id="sales-body"></div>
    <div class="modal-actions"><button class="btn btn-primary" id="sales-close">閉じる</button></div>`,
    true
  );
  const show = async () => {
    const sales = await salesOfDay(modal.querySelector('#sales-date').value);
    const t = summarizeSales(sales);
    modal.querySelector('#sales-body').innerHTML = `
      <p class="summary-total">${formatYen(t.total)}</p>
      <table class="checkout-table">
        <tr><td>遊技料金</td><td>${formatYen(t.play)}</td></tr>
        <tr><td>ドリンク</td><td>${formatYen(t.drink)}</td></tr>
        <tr><td>フード</td><td>${formatYen(t.food)}</td></tr>
        <tr><td>備品・その他</td><td>${formatYen(t.misc)}</td></tr>
        <tr><td>利用人数／会計件数</td><td>${t.people}名／${t.count}件</td></tr>
      </table>
      ${sales.length ? sales.map(saleHtml).join('') : '<p class="hint-text">この日の会計はありません。</p>'}`;
  };
  modal.querySelector('#sales-date').addEventListener('change', show);
  modal.querySelector('#sales-close').addEventListener('click', closeModal);
  show();
}

// ----------------------------------------------------------
// 8. PIN・設定・バックアップ
// ----------------------------------------------------------
function openPinModal(onSuccess) {
  const modal = openModal(`
    <h2>PINコード入力</h2>
    <input id="pin-input" type="password" inputmode="numeric" maxlength="8" placeholder="PINコード" />
    <p id="pin-error" class="error-text hidden">PINコードが違います</p>
    <div class="modal-actions">
      <button class="btn btn-secondary" id="pin-cancel">キャンセル</button>
      <button class="btn btn-primary" id="pin-submit">確認</button>
    </div>`);
  const submit = () => {
    if (modal.querySelector('#pin-input').value === appState.settings.pin) {
      closeModal();
      onSuccess();
    } else {
      modal.querySelector('#pin-error').classList.remove('hidden');
    }
  };
  modal.querySelector('#pin-cancel').addEventListener('click', closeModal);
  modal.querySelector('#pin-submit').addEventListener('click', submit);
  modal.querySelector('#pin-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') submit();
  });
}

function openSettingsModal() {
  const s = appState.settings;
  const num = (id, label, value) => `<label>${label} <input type="number" id="${id}" value="${value}" min="0" /></label>`;
  openModal(
    `<h2>設定</h2>
    <h3>料金設定</h3>
    ${Object.keys(MEMBER_TYPE_LABELS)
      .map(
        (type) => `
      <div class="settings-row">
        <span class="settings-row-label">${MEMBER_TYPE_LABELS[type]}</span>
        ${num(`s-${type}-hourly`, '最初の1時間', s.pricing[type].hourly)}
        ${num(`s-${type}-per10`, '10分', s.pricing[type].per10min)}
        ${num(`s-${type}-pack`, '3hパック', s.pricing[type].pack3h)}
      </div>`
      )
      .join('')}
    <h3>昼パック（学生は会員と同じ料金）</h3>
    <div class="settings-row">
      ${num('s-ft-start', '開始（時）', s.freeTime.startHour)}
      ${num('s-ft-end', '終了（時）', s.freeTime.endHour)}
      ${num('s-ft-member', '会員料金', s.freeTime.memberPrice)}
      ${num('s-ft-general', '一般料金', s.freeTime.generalPrice)}
    </div>
    <h3>ドリンク・フード</h3>
    <div class="settings-row">
      ${s.drinkPrices.map((p, i) => num(`s-drink-${i}`, DRINK_NAMES[i] || `ドリンク${i + 1}`, p)).join('')}
      ${num('s-food', 'フード', s.foodPrice)}
    </div>
    <h3>売上の日付切り替え</h3>
    <div class="settings-row">${num('s-dayhour', '切り替え（時）', s.dayChangeHour)}</div>
    <h3>PINコード変更</h3>
    <div class="settings-row">
      <label>新しいPIN <input type="text" id="s-pin" value="${escapeHtml(s.pin)}" /></label>
    </div>
    <h3>バックアップ／復元</h3>
    <div class="settings-row">
      <button class="btn btn-secondary" id="export-btn">JSONバックアップをダウンロード</button>
      <label class="btn btn-secondary file-label">JSONを復元
        <input type="file" id="import-input" accept="application/json" style="display:none" />
      </label>
    </div>
    <p id="import-msg" class="hint-text"></p>
    <div class="modal-actions">
      <button class="btn btn-secondary" id="settings-cancel">閉じる</button>
      <button class="btn btn-primary" id="settings-save">保存</button>
    </div>`,
    true
  );
  document.getElementById('settings-cancel').addEventListener('click', closeModal);
  document.getElementById('settings-save').addEventListener('click', saveSettingsFromForm);
  document.getElementById('export-btn').addEventListener('click', exportBackup);
  document.getElementById('import-input').addEventListener('change', importBackup);
}

async function saveSettingsFromForm() {
  const s = JSON.parse(JSON.stringify(appState.settings));
  const invalid = [];
  const read = (id, label, max = Infinity) => {
    const raw = document.getElementById(id).value;
    const num = Number(raw);
    if (raw === '' || !(num >= 0 && num <= max)) invalid.push(label);
    return num;
  };

  Object.entries(MEMBER_TYPE_LABELS).forEach(([type, label]) => {
    s.pricing[type].hourly = read(`s-${type}-hourly`, `${label}：1時間料金`);
    s.pricing[type].per10min = read(`s-${type}-per10`, `${label}：10分料金`);
    s.pricing[type].pack3h = read(`s-${type}-pack`, `${label}：3時間パック料金`);
  });
  s.freeTime.startHour = read('s-ft-start', '昼パック：開始時刻', 23);
  s.freeTime.endHour = read('s-ft-end', '昼パック：終了時刻', 24);
  s.freeTime.memberPrice = read('s-ft-member', '昼パック：会員料金');
  s.freeTime.generalPrice = read('s-ft-general', '昼パック：一般料金');
  s.freeTime.studentPrice = s.freeTime.memberPrice;
  s.drinkPrices = s.drinkPrices.map((_, i) => read(`s-drink-${i}`, `${DRINK_NAMES[i]}の価格`));
  s.foodPrice = read('s-food', 'フードの価格');
  s.dayChangeHour = read('s-dayhour', '日付の切り替え時刻', 23);
  s.pin = document.getElementById('s-pin').value || s.pin;

  if (invalid.length > 0) {
    alert(`以下の項目が未入力、または不正な値です。\n保存を中止しました：\n\n・${invalid.join('\n・')}`);
    return;
  }
  await BilliardDB.put('settings', { key: 'config', value: s });
  appState.settings = s;
  notifyOthers();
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
    schemaVersion: 3,
    settings: settingsRec ? settingsRec.value : null,
    tickets,
    sales,
    customers,
  };
  const url = URL.createObjectURL(new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = `billiard_backup_${businessDay(new Date())}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** 復元は全ストアを1つのトランザクションで置き換える（失敗したら何も変わらない） */
async function importBackup(event) {
  const file = event.target.files[0];
  if (!file) return;
  const msgEl = document.getElementById('import-msg');
  try {
    const data = JSON.parse(await file.text());
    const stores = {};
    ['tickets', 'sales', 'customers'].forEach((name) => {
      if (data && Array.isArray(data[name])) stores[name] = data[name];
    });
    if (data && data.settings) stores.settings = [{ key: 'config', value: data.settings }];
    if (Object.keys(stores).length === 0) throw new Error('このシステムのバックアップではありません');
    const nowSales = (await BilliardDB.getAll('sales')).length;
    const when = data.exportedAt ? new Date(data.exportedAt).toLocaleString('ja-JP') : '日時不明';
    if (
      !confirm(
        `いまのデータを、バックアップの内容に置き換えます。\n作成日時：${when}\n売上の件数：いま ${nowSales}件 → 復元後 ${stores.sales ? stores.sales.length : nowSales}件\n\nバックアップより後の会計は消えます。よろしいですか？`
      )
    )
      return;
    await BilliardDB.replaceStores(stores);
    notifyOthers();
    msgEl.textContent = '復元が完了しました。ページを再読み込みします。';
    msgEl.classList.remove('error-text');
    setTimeout(() => location.reload(), 1200);
  } catch (err) {
    msgEl.textContent = `復元に失敗しました：${err.message}`;
    msgEl.classList.add('error-text');
  } finally {
    event.target.value = '';
  }
}

// ----------------------------------------------------------
// 9. 描画
// ----------------------------------------------------------
function countTicketsByTable() {
  const counts = Object.fromEntries(TABLE_IDS.map((id) => [id, 0]));
  Object.values(appState.tickets).forEach((t) => {
    if (t.tableId in counts) counts[t.tableId] += 1;
  });
  return counts;
}

function renderTableSummary() {
  const counts = countTicketsByTable();
  document.getElementById('table-summary').innerHTML = TABLE_IDS.filter((id) => id !== 'other' || counts[id])
    .map(
      (id) =>
        `<span class="table-badge ${counts[id] ? 'busy' : 'empty'}">${TABLE_LABELS[id]}：${counts[id] ? `${counts[id]}組` : '空き'}</span>`
    )
    .join('');
}

const personStatus = (p) => (p.endTime ? 'ended' : p.currentPauseStart ? 'paused' : 'active');

function personMeta(x) {
  const status = { ended: '終了', paused: '離席中', active: 'プレイ中' }[personStatus(x.p)];
  return `${status}・${formatTime(x.p.startTime)}開始${x.p.endTime ? `〜${formatTime(x.p.endTime)}` : ''}・${formatMinutes(x.minutes)}・${x.label}`;
}

function renderPerson(x) {
  const { p } = x;
  const status = personStatus(p);
  const button = (action, label, cls = '') =>
    `<button class="mini ${cls}" data-action="${action}" data-pid="${p.participantId}">${label}</button>`;
  return `
    <div class="person ${status}" data-person="${p.participantId}">
      <div class="person-head">
        <span class="person-name">${escapeHtml(p.name)}（${MEMBER_TYPE_LABELS[p.memberType]}）</span>
        <span class="person-fee">${formatYen(x.fee)}</span>
      </div>
      <div class="person-meta">${escapeHtml(personMeta(x))}</div>
      <div class="person-actions">
        ${status === 'ended' ? button('reopen', '終了を取り消す') : button('pause', status === 'paused' ? '戻った' : '離席') + button('finish', '終了')}
        ${button('pay', 'この人だけ会計')}
        ${button('edit-person', '名前・区分')}
        ${button('remove-person', '削除', 'danger')}
      </div>
    </div>`;
}

function renderTicketCard(ticket, now) {
  const s = appState.settings;
  const c = computeTicket(ticket, now);
  const running = c.people.filter((x) => !x.p.endTime);
  const allPaused = running.length > 0 && running.every((x) => x.p.currentPauseStart);
  const ownerName = (id) => {
    const p = ticket.participants.find((x) => x.participantId === id);
    return p ? `${p.name}の分` : 'グループ共通';
  };

  const itemsHtml = ticket.items.length
    ? ticket.items
        .map(
          (i) => `
      <div class="item-row">
        <span class="item-label">${escapeHtml(i.label)} × ${i.qty}
          <span class="item-owner">${escapeHtml(ownerName(i.ownerId))}</span></span>
        <span class="item-price">${formatYen(i.price * i.qty)}</span>
        <button class="mini" data-action="item-minus" data-item="${i.itemId}" aria-label="1つ減らす">−</button>
        <button class="mini" data-action="item-plus" data-item="${i.itemId}" aria-label="1つ増やす">＋</button>
        <button class="mini" data-action="item-edit" data-item="${i.itemId}">編集</button>
        <button class="mini danger" data-action="item-remove" data-item="${i.itemId}">取消</button>
      </div>`
        )
        .join('')
    : '<p class="no-items">注文はまだありません</p>';

  const orderButtons = [
    ...s.drinkPrices.map((price, i) => ['drink', DRINK_NAMES[i] || 'ドリンク', price]),
    ['food', 'フード', s.foodPrice],
  ]
    .map(
      ([kind, label, price]) =>
        `<button class="btn btn-small" data-action="order" data-kind="${kind}" data-label="${label}" data-price="${price}">${label} ${price}円</button>`
    )
    .join('');

  return `
    <div class="table-card ${allPaused ? 'paused' : 'active'}" data-ticket="${ticket.ticketId}">
      <div class="card-top-row">
        <h3>${escapeHtml(ticket.title)}（${ticket.participants.length}名${ticket.paidCount ? `・会計済み${ticket.paidCount}名` : ''}）</h3>
        <select class="table-select" aria-label="台">${tableOptions(ticket.tableId)}</select>
      </div>
      <p class="current-fee">合計 <span data-total>${formatYen(c.total)}</span>
        <span class="sub-fee" data-sub>遊技 ${formatYen(c.playTotal)} ／ 注文 ${formatYen(c.itemsTotal)}</span>
      </p>
      <ul class="breakdown">${breakdownHtml(c.people)}</ul>

      ${c.people.map(renderPerson).join('')}
      <div class="control-row">
        <button class="mini" data-action="add-people">＋ 人を追加</button>
        ${running.length > 1 ? `<button class="mini" data-action="pause-all">${allPaused ? '全員戻った' : '全員離席'}</button>` : ''}
        ${running.length > 1 ? '<button class="mini" data-action="finish-all">全員終了</button>' : ''}
      </div>

      <div class="section-title">注文</div>
      <div class="items-list">${itemsHtml}</div>
      <select class="owner-select" aria-label="誰の分の注文か">${ownerOptions(ticket, orderOwner[ticket.ticketId])}</select>
      <div class="extras-row">${orderButtons}
        <button class="btn btn-small" data-action="order-misc">＋備品</button>
      </div>

      <div class="control-row">
        <button class="btn btn-danger" data-action="checkout">会計へ</button>
        <button class="btn btn-secondary" data-action="cancel-ticket">伝票を取消</button>
      </div>
    </div>`;
}

function renderTicketList() {
  const grid = document.getElementById('ticket-grid');
  const tickets = Object.values(appState.tickets).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  if (tickets.length === 0) {
    grid.innerHTML = '<p class="empty-state">現在、開いている伝票はありません。「＋ 新規受付」から受付してください。</p>';
    return;
  }
  const now = new Date();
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
          </div>`;
      }
    })
    .join('');
}

/** 毎秒の更新は金額と時間の文字だけを書き換える（選択中のメニューが閉じないように） */
function updateLiveValues() {
  const now = new Date();
  document.querySelectorAll('[data-ticket]').forEach((card) => {
    const ticket = appState.tickets[card.dataset.ticket];
    if (!ticket) return;
    try {
      const c = computeTicket(ticket, now);
      const set = (el, text) => {
        if (el.textContent !== text) el.textContent = text;
      };
      set(card.querySelector('[data-total]'), formatYen(c.total));
      set(card.querySelector('[data-sub]'), `遊技 ${formatYen(c.playTotal)} ／ 注文 ${formatYen(c.itemsTotal)}`);
      const html = breakdownHtml(c.people);
      const list = card.querySelector('.breakdown');
      if (list.innerHTML !== html) list.innerHTML = html;
      c.people.forEach((x) => {
        const el = card.querySelector(`[data-person="${x.p.participantId}"]`);
        if (!el) return;
        set(el.querySelector('.person-fee'), formatYen(x.fee));
        set(el.querySelector('.person-meta'), personMeta(x));
      });
    } catch (err) {
      console.error(err);
    }
  });
}

function renderAll() {
  renderTableSummary();
  renderTicketList();
  renderTodaySummary();
}

// ----------------------------------------------------------
// 10. 伝票カードの操作（まとめて1か所で受ける）
// ----------------------------------------------------------
async function handleCardAction(button) {
  const ticketId = button.closest('[data-ticket]').dataset.ticket;
  const ticket = appState.tickets[ticketId];
  if (!ticket) return;
  const { action, pid, item } = button.dataset;
  const person = ticket.participants.find((p) => p.participantId === pid);
  const now = new Date().toISOString();

  switch (action) {
    case 'pause':
      if (person.currentPauseStart) resumePerson(person, now);
      else pausePerson(person, now);
      return saveTicket(ticket);
    case 'finish':
      finishPerson(person, now);
      return saveTicket(ticket);
    case 'reopen': {
      const gap = Math.floor((Date.now() - new Date(person.endTime).getTime()) / 60000);
      if (
        gap >= 1 &&
        !confirm(`終了していた${gap}分も、プレイ時間として料金に含まれます（押し間違いの取消用）。\n帰ったお客様が戻った場合は、キャンセルして「＋人を追加」を使ってください。\n\n終了を取り消しますか？`)
      )
        return;
      person.endTime = null;
      return saveTicket(ticket);
    }
    case 'pause-all': {
      const running = ticket.participants.filter((p) => !p.endTime);
      const allPaused = running.every((p) => p.currentPauseStart);
      running.forEach((p) => (allPaused ? resumePerson(p, now) : pausePerson(p, now)));
      return saveTicket(ticket);
    }
    case 'finish-all':
      if (!confirm('全員の利用時間を、いまの時刻で終了しますか？')) return;
      ticket.participants.forEach((p) => finishPerson(p, now));
      return saveTicket(ticket);
    case 'pay':
      return openCheckoutModal(ticketId, pid);
    case 'checkout':
      return openCheckoutModal(ticketId);
    case 'edit-person':
      return openEditPersonModal(ticketId, pid);
    case 'remove-person':
      return removeParticipant(ticketId, pid);
    case 'add-people':
      return openAddPeopleModal(ticketId);
    case 'cancel-ticket':
      return cancelTicket(ticketId);
    case 'order':
      return addItem(
        ticketId,
        button.dataset.kind,
        button.dataset.label,
        Number(button.dataset.price),
        currentOwner(ticket)
      );
    case 'order-misc':
      return openMiscItemModal(ticketId);
    case 'item-plus':
      return changeItemQty(ticketId, item, 1);
    case 'item-minus':
      return changeItemQty(ticketId, item, -1);
    case 'item-edit':
      return openEditItemModal(ticketId, item);
    case 'item-remove':
      return removeItem(ticketId, item);
    default:
  }
}

function bindEvents() {
  const grid = document.getElementById('ticket-grid');
  grid.addEventListener('click', (e) => {
    const button = e.target.closest('[data-action]');
    if (!button) return;
    handleCardAction(button).catch((err) => {
      console.error(err);
      alert(`保存に失敗しました：${err.message}`);
    });
  });
  grid.addEventListener('change', (e) => {
    const card = e.target.closest('[data-ticket]');
    const ticket = card && appState.tickets[card.dataset.ticket];
    if (!ticket) return;
    if (e.target.classList.contains('table-select')) {
      ticket.tableId = e.target.value;
      saveTicket(ticket).catch((err) => alert(`保存に失敗しました：${err.message}`));
    } else if (e.target.classList.contains('owner-select')) {
      orderOwner[ticket.ticketId] = e.target.value || null;
    }
  });
  document.getElementById('new-reception-btn').addEventListener('click', openReceptionModal);
  document.getElementById('sales-btn').addEventListener('click', openSalesModal);
  document.getElementById('settings-btn').addEventListener('click', () => openPinModal(openSettingsModal));
}

// ----------------------------------------------------------
// 11. 起動
// ----------------------------------------------------------
async function initApp() {
  const defaults = JSON.parse(JSON.stringify(BilliardFee.DEFAULT_SETTINGS));
  const saved = await BilliardDB.get('settings', 'config');
  appState.settings = saved ? { ...defaults, ...saved.value } : defaults;
  await BilliardDB.put('settings', { key: 'config', value: appState.settings });

  appState.tickets = {};
  for (const stored of await BilliardDB.getAll('tickets')) {
    try {
      const ticket = migrateTicket(stored);
      if (ticket !== stored) await BilliardDB.put('tickets', ticket);
      appState.tickets[ticket.ticketId] = ticket;
    } catch (err) {
      console.error('伝票の読み込みに失敗しました', stored, err);
    }
  }

  if (channel) channel.onmessage = () => reloadFromDb().catch((err) => console.error(err));
  renderAll();
  let today = businessDay(new Date());
  setInterval(() => {
    updateLiveValues();
    if (businessDay(new Date()) !== today) {
      today = businessDay(new Date());
      renderTodaySummary();
    }
  }, 1000);
}

window.addEventListener('DOMContentLoaded', () => {
  bindEvents();
  window.__appReadyPromise = initApp().catch((err) => {
    console.error(err);
    document.getElementById('today-summary').textContent = `起動に失敗しました：${err.message}`;
  });
});

window.appState = appState;
