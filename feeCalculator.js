/**
 * ==========================================================
 * ビリヤード店 料金自動計算ロジック（Phase 0：コア部分）
 * ==========================================================
 * 設計書 v1.0「4章：料金計算ロジック仕様」に基づく実装。
 * 通常料金／3時間パック（複数回）／フリータイムを算出し、
 * 最安値を自動採用する。副作用のない純粋関数として実装。
 *
 * ブラウザ（<script>タグ読み込み）と Node.js（require）の
 * 両方で動作するよう、UMD風の簡易ラッパーにしている。
 * ==========================================================
 */
(function (root, factory) {
  const mod = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = mod; // Node.js（テスト実行用）
  } else {
    root.BilliardFee = mod; // ブラウザ用グローバル
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // --------------------------------------------------------
  // セクション1：デフォルト料金設定（設計書 5.3 のデータ構造に対応）
  // --------------------------------------------------------
  const DEFAULT_SETTINGS = {
    pricing: {
      general: { hourly: 720, per10min: 120, pack3h: 1800 },
      member: { hourly: 600, per10min: 100, pack3h: 1500 },
      // 学生料金は「仮設定」。店舗側の設定画面で自由に変更可能とする。
      student: { hourly: 600, per10min: 100, pack3h: 1500, isTemporary: true },
    },
    freeTime: {
      startHour: 13,
      endHour: 18,
      memberPrice: 1500,
      generalPrice: 1800,
      studentPrice: 1500,
    },
    drinkPrices: [250, 200, 150, 100],
    foodPrice: 350,
    pin: '0000',
  };

  // --------------------------------------------------------
  // セクション2：ユーティリティ関数
  // --------------------------------------------------------
  function ceilTo10MinUnits(minutes) {
    if (minutes <= 0) return 0;
    return Math.ceil(minutes / 10);
  }

  function calcNormalFee(minutes, rate) {
    return ceilTo10MinUnits(minutes) * rate.per10min;
  }

  function toDecimalHour(date) {
    return date.getHours() + date.getMinutes() / 60 + date.getSeconds() / 3600;
  }

  // --------------------------------------------------------
  // セクション3：候補①「通常料金」
  // --------------------------------------------------------
  function candidateNormal(actualPlayMinutes, rate) {
    const amount = calcNormalFee(actualPlayMinutes, rate);
    return { label: 'normal', amount, detail: { actualPlayMinutes, per10min: rate.per10min } };
  }

  // --------------------------------------------------------
  // セクション4：候補②「3時間パック（N回）＋端数の組み合わせ」
  // --------------------------------------------------------
  function candidatePack(actualPlayMinutes, rate) {
    const PACK_MINUTES = 180;
    const maxN = Math.floor(actualPlayMinutes / PACK_MINUTES) + 1;
    let best = null;

    for (let n = 0; n <= maxN; n++) {
      const remaining = actualPlayMinutes - n * PACK_MINUTES;
      let amount;
      if (remaining <= 0) {
        amount = n * rate.pack3h;
      } else {
        amount = n * rate.pack3h + calcNormalFee(remaining, rate);
      }
      if (best === null || amount < best.amount) {
        best = { label: 'pack', amount, detail: { packCount: n, remainingMinutes: Math.max(remaining, 0) } };
      }
    }
    return best;
  }

  // --------------------------------------------------------
  // セクション5：候補③「フリータイム」
  // --------------------------------------------------------
  function candidateFreeTime(startTime, endTime, freeTimePrice, freeTimeSettings) {
    // 日付が変わるセッション（深夜0時をまたぐ場合）に、時刻の「時」だけで判定すると
    // 誤ってフリータイムと判定されてしまう恐れがあるため、日付が同じであることも確認する
    const sameDay =
      startTime.getFullYear() === endTime.getFullYear() &&
      startTime.getMonth() === endTime.getMonth() &&
      startTime.getDate() === endTime.getDate();

    const startDec = toDecimalHour(startTime);
    const endDec = toDecimalHour(endTime);
    const withinRange = sameDay && startDec >= freeTimeSettings.startHour && endDec <= freeTimeSettings.endHour;
    if (!withinRange) return null;
    return { label: 'freeTime', amount: freeTimePrice, detail: { startHour: startDec, endHour: endDec } };
  }

  // --------------------------------------------------------
  // セクション6：メイン関数（最安値の自動判定）
  // --------------------------------------------------------
  function calculateFee({ actualPlayMinutes, memberType, startTime, endTime, settings }) {
    if (typeof actualPlayMinutes !== 'number' || actualPlayMinutes < 0) {
      throw new Error('actualPlayMinutes は0以上の数値である必要があります');
    }
    if (!['general', 'member', 'student'].includes(memberType)) {
      throw new Error(`不正な memberType です: ${memberType}`);
    }
    if (!(startTime instanceof Date) || !(endTime instanceof Date)) {
      throw new Error('startTime / endTime は Date オブジェクトである必要があります');
    }
    if (endTime < startTime) {
      throw new Error('endTime が startTime より前になっています');
    }

    const cfg = settings || DEFAULT_SETTINGS;
    const rate = cfg.pricing[memberType];

    const candidates = [];
    candidates.push(candidateNormal(actualPlayMinutes, rate));
    candidates.push(candidatePack(actualPlayMinutes, rate));

    const freeTimePriceKey =
      memberType === 'general' ? 'generalPrice' : memberType === 'member' ? 'memberPrice' : 'studentPrice';
    const freeTimeCandidate = candidateFreeTime(startTime, endTime, cfg.freeTime[freeTimePriceKey], cfg.freeTime);
    if (freeTimeCandidate) candidates.push(freeTimeCandidate);

    if (candidates.length === 0) {
      throw new Error('料金候補が算出できませんでした（想定外の状態）');
    }

    const best = candidates.reduce((min, c) => (c.amount < min.amount ? c : min));

    return { finalAmount: best.amount, chosen: best.label, candidates };
  }

  // --------------------------------------------------------
  // セクション7：公開インターフェース
  // --------------------------------------------------------
  return {
    DEFAULT_SETTINGS,
    ceilTo10MinUnits,
    calcNormalFee,
    candidateNormal,
    candidatePack,
    candidateFreeTime,
    calculateFee,
  };
});
