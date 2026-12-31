/**
 * ==========================================================
 * ビリヤード＆ダーツ 料金自動計算ロジック（お客様1人分）
 * ==========================================================
 * 料金表（初期値）
 *   会員・学生：最初の1時間600円 / 以降10分ごと100円 / 3時間パック1500円
 *   一般      ：最初の1時間720円 / 以降10分ごと120円 / 3時間パック1800円
 *   昼パック  ：13:00〜18:00 は 1500円（一般1800円）
 *
 * ルール
 *   - 最初の1時間は、10分でも20分でも1時間料金
 *   - 1時間を超えた分は10分単位（5分以上は切り上げ、4分以下は切り捨て）
 *   - 考えられる組み合わせをすべて計算し、一番安いものを採用する
 *   - パックを使った後の余り時間は「延長」として10分単位で計算する
 *     （余りに対して最初の1時間料金をもう一度取ることはしない）
 *
 * ブラウザ（<script>）と Node.js（require）の両方で動作する。
 * ==========================================================
 */
(function (root, factory) {
  const mod = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = mod;
  } else {
    root.BilliardFee = mod;
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const DEFAULT_SETTINGS = {
    pricing: {
      general: { hourly: 720, per10min: 120, pack3h: 1800 },
      member: { hourly: 600, per10min: 100, pack3h: 1500 },
      student: { hourly: 600, per10min: 100, pack3h: 1500 },
    },
    freeTime: {
      startHour: 13,
      endHour: 18,
      memberPrice: 1500,
      generalPrice: 1800,
      studentPrice: 1500,
    },
    // 並び順：ビンコーラ / ジュース / お茶・水 / その他ドリンク
    drinkPrices: [250, 200, 150, 100],
    foodPrice: 350,
    dayChangeHour: 6, // 売上の「1日」が切り替わる時刻
    pin: '0000',
  };

  const PACK_MINUTES = 180;

  /** 延長時間の10分単位数（5分以上切り上げ、4分以下切り捨て） */
  function extensionUnits(minutes) {
    if (minutes <= 0) return 0;
    return Math.floor((minutes + 5) / 10);
  }

  /** 通常料金（最初の1時間は固定） */
  function calcNormalFee(minutes, rate) {
    return rate.hourly + extensionUnits(minutes - 60) * rate.per10min;
  }

  /** 3時間パックを1回以上使う場合の最安値。該当なしなら null */
  function bestPack(minutes, rate) {
    let best = null;
    const maxN = Math.floor(minutes / PACK_MINUTES) + 1;
    for (let n = 1; n <= maxN; n++) {
      const remaining = Math.max(minutes - n * PACK_MINUTES, 0);
      const amount = n * rate.pack3h + extensionUnits(remaining) * rate.per10min;
      if (!best || amount < best.amount) best = { amount, packCount: n, remaining };
    }
    return best;
  }

  /** パック適用後の部分や昼パック時間外など「余り」の最安値（最初の1時間料金なし） */
  function cheapestExtra(minutes, rate) {
    if (minutes <= 0) return { amount: 0, packCount: 0, remaining: 0 };
    const linear = { amount: extensionUnits(minutes) * rate.per10min, packCount: 0, remaining: minutes };
    const pack = bestPack(minutes, rate);
    return pack.amount < linear.amount ? pack : linear;
  }

  function describePack(packCount, remaining) {
    const rest = extensionUnits(remaining) > 0 ? ` ＋ 延長${remaining}分` : '';
    return `3時間パック×${packCount}${rest}`;
  }

  /**
   * 1人分の遊技料金を計算する
   * @param {object} p
   * @param {number} p.playMinutes    実プレイ時間（分）。離席時間は除いた値
   * @param {number} p.windowMinutes  そのうち昼パックの時間帯にプレイした分数
   * @param {'member'|'student'|'general'} p.memberType
   * @param {object} [p.settings]
   * @returns {{finalAmount:number, chosen:string, label:string, candidates:object[]}}
   */
  function calculateFee({ playMinutes, windowMinutes = 0, memberType, settings }) {
    if (typeof playMinutes !== 'number' || !(playMinutes >= 0)) {
      throw new Error('playMinutes は0以上の数値である必要があります');
    }
    if (!['general', 'member', 'student'].includes(memberType)) {
      throw new Error(`不正な memberType です: ${memberType}`);
    }
    const cfg = settings || DEFAULT_SETTINGS;
    const rate = cfg.pricing[memberType];

    // 開始直後（0秒）以外は、1分未満でも最初の1時間料金がかかる
    if (playMinutes === 0) {
      return { finalAmount: 0, chosen: 'none', label: '利用なし', candidates: [] };
    }
    const minutes = Math.floor(playMinutes);
    const inWindow = Math.min(windowMinutes, playMinutes);

    const candidates = [{ chosen: 'normal', amount: calcNormalFee(minutes, rate), label: '通常料金' }];

    const pack = bestPack(minutes, rate);
    candidates.push({ chosen: 'pack', amount: pack.amount, label: describePack(pack.packCount, pack.remaining) });

    if (inWindow > 0) {
      const priceKey = `${memberType}Price`;
      const dayPrice = cfg.freeTime[priceKey];
      // 時間外の分数は、秒の端数を含んだまま引き算してから切り捨てる（ms単位に丸めて誤差を防ぐ）
      const outside = Math.floor(Math.round((playMinutes - inWindow) * 60000) / 60000);
      const extra = cheapestExtra(outside, rate);
      let label = '昼パック';
      if (extensionUnits(outside) > 0) {
        label += extra.packCount > 0
          ? ` ＋ 時間外 ${describePack(extra.packCount, extra.remaining)}`
          : ` ＋ 時間外${outside}分`;
      }
      candidates.push({ chosen: 'freeTime', amount: dayPrice + extra.amount, label });
    }

    // 同額の場合はパック類を優先（後から追加した候補を優先する）
    const best = candidates.reduce((min, c) => (c.amount <= min.amount ? c : min));
    return { finalAmount: best.amount, chosen: best.chosen, label: best.label, candidates };
  }

  /** [from, to) のうち、各日の startHour〜endHour に重なる時間をmsで返す（日ごと） */
  function addWindowOverlap(map, from, to, startHour, endHour) {
    const day = new Date(from);
    day.setHours(0, 0, 0, 0);
    while (day.getTime() < to) {
      const s = new Date(day);
      s.setHours(startHour, 0, 0, 0);
      const e = new Date(day);
      e.setHours(endHour, 0, 0, 0);
      const overlap = Math.min(to, e.getTime()) - Math.max(from, s.getTime());
      if (overlap > 0) map.set(day.getTime(), (map.get(day.getTime()) || 0) + overlap);
      day.setDate(day.getDate() + 1);
    }
  }

  /**
   * 参加者の利用状況（離席を除いた分数と、そのうち昼パック時間帯の分数）を求める
   * @param {{startTime:string, endTime?:string|null, pauseLogs?:object[], currentPauseStart?:string|null}} person
   * @param {Date} now
   * @param {object} settings
   */
  function computeUsage(person, now, settings) {
    const cfg = settings || DEFAULT_SETTINGS;
    const start = new Date(person.startTime).getTime();
    const end = Math.max(start, person.endTime ? new Date(person.endTime).getTime() : now.getTime());

    const pauses = (person.pauseLogs || []).map((l) => [new Date(l.start).getTime(), new Date(l.end).getTime()]);
    if (person.currentPauseStart) pauses.push([new Date(person.currentPauseStart).getTime(), end]);
    pauses.sort((a, b) => a[0] - b[0]);

    // 離席を除いた「実際にプレイしていた区間」を作る
    const segments = [];
    let cursor = start;
    for (const [ps, pe] of pauses) {
      const s = Math.min(Math.max(ps, cursor), end);
      const e = Math.min(Math.max(pe, cursor), end);
      if (s > cursor) segments.push([cursor, s]);
      cursor = Math.max(cursor, e);
    }
    if (end > cursor) segments.push([cursor, end]);

    const { startHour, endHour } = cfg.freeTime;
    const windows = new Map();
    let activeMs = 0;
    for (const [s, e] of segments) {
      activeMs += e - s;
      if (startHour < endHour) addWindowOverlap(windows, s, e, startHour, endHour);
    }
    // 日をまたぐ利用でも昼パックは1回分（重なりが最も長い日）
    const windowMs = windows.size ? Math.max(...windows.values()) : 0;

    return { playMinutes: activeMs / 60000, windowMinutes: windowMs / 60000 };
  }

  return { DEFAULT_SETTINGS, PACK_MINUTES, extensionUnits, calcNormalFee, bestPack, calculateFee, computeUsage };
});
