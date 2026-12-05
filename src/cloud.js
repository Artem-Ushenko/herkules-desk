// Звіт закриття зміни в Telegram через Apps Script-проксі — той самий скрипт,
// що вже приймає звіти від сестринського проєкту (Геркулес Шоп, mini_shop_POS/
// gerkules-snapshot-proxy.gs): doPost перевіряє token і, якщо в тілі є report,
// пересилає його особисто двом підписаним людям у Telegram (BOT_TOKEN/
// ALLOWED_USER_IDS — налаштування самого проксі).
// Клуб шле лише текст звіту, без снапшота бази — локальний бекап (backup.js)
// уже покриває це окремо.
//
// URL і токен проксі задаються в Налаштуваннях і живуть у meta-сторі (IndexedDB
// пристрою), НЕ в публічному бандлі. Принцип незмінний: закриття зміни ніколи
// не чекає мережу і не падає через неї — невдала відправка ставить звіт у чергу
// (localStorage) і повторюється при наступному online/старті застосунку.

import { CONFIG } from './config.js';
import { getMeta, setMeta } from './db.js';

const REPORTS_KEY = 'herkules:pendingReports';
const MAX_QUEUED_REPORTS = 20;
const SEND_TIMEOUT_MS = 30_000;

function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function fmtTime(ts) {
  return new Date(ts).toLocaleTimeString('uk-UA', { hour: '2-digit', minute: '2-digit' });
}

function fmtDate(ts) {
  return new Date(ts).toLocaleDateString('uk-UA', { day: '2-digit', month: '2-digit', year: 'numeric' });
}

function money(n) {
  return `${Math.round(Number(n) || 0).toLocaleString('uk-UA')} ₴`;
}

// 1 тренування, 2 тренування, 5 тренувань, 11 тренувань, 21 тренування
function sessionsWord(n) {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 >= 1 && mod10 <= 4 && !(mod100 >= 11 && mod100 <= 14)) return 'тренування';
  return 'тренувань';
}

// Заголовок з назвою клубу на окремому рядку відокремлює звіт від звітів
// сестринського проєкту (Геркулес Шоп, mini_shop_POS), що йдуть у той самий
// Telegram-чат власника.
export function formatShiftCloseReport(shift) {
  const bySystem = shift.closedBy === 'system';
  const lines = [
    `🏋️ <b>${esc(CONFIG.CLUB_NAME.toUpperCase())}</b>`,
    // Перерахунок закритої зміни (shifts.js: recalcClosedShift) — той самий
    // звіт з позначкою, щоб не сплутати з закриттям сьогоднішньої зміни
    ...(shift.editedAt ? [`✏️ <b>Виправлений звіт</b> зміни від ${fmtDate(shift.openedAt)} — змінено спосіб оплати`] : []),
    `${bySystem ? '🔴' : '✅'} Зміну закрито о ${fmtTime(shift.closedAt)}` +
      (bySystem ? ' <b>автоматично системою</b> (не закрили вручну)' : ''),
    `👤 ${esc(shift.staff)} · відкрито о ${fmtTime(shift.openedAt)}`,
    `🚪 Візитів за вже купленим абонементом: ${shift.plainVisitCount}`,
    `🛒 Продано абонементів: ${shift.subscriptionSaleCount} на суму ${money(shift.subscriptionSaleTotal)}`,
    `💰 Оплат разом: ${shift.paymentCount} на суму <b>${money(shift.total)}</b> ` +
      `(готівка ${money(shift.cashTotal)} · картка ${money(shift.cardTotal)})`
  ];
  if (shift.correctionCount) {
    lines.push(`↩️ Виправлення оплат з минулих змін: ${shift.correctionCount} на суму ${money(shift.correctionTotal)} ` +
      `(готівка ${money(shift.correctionCash)} · картка ${money(shift.correctionCard)})`);
  }
  // Записи змін, закритих до появи поля, його не мають — рядок просто не пишеться
  if (shift.trainerSessions?.length) {
    lines.push('🤝 Персональні тренування: ' +
      shift.trainerSessions.map((t) => `${esc(t.name)} ${t.sessions} ${sessionsWord(t.sessions)}`).join(', '));
  }
  if (!bySystem) {
    lines.push(`💵 Готівка на початку зміни: ${money(shift.openingCash ?? 0)}`);
    lines.push(shift.countedCash != null
      ? (shift.countedCash === shift.expectedCash
        ? `💵 Готівка на кінець зміни: ${money(shift.countedCash)} — ✓ зійшлося`
        : `💵 Готівка на кінець зміни: ${money(shift.countedCash)}, мало бути ${money(shift.expectedCash)} — ⚠️ Δ ${shift.countedCash - shift.expectedCash > 0 ? '+' : ''}${money(shift.countedCash - shift.expectedCash)}`)
      : `💵 Готівку на кінець зміни не перераховано (мало бути ${money(shift.expectedCash)})`);
  }
  return lines.join('\n');
}

export async function getCloudReportConfig() {
  return getMeta('cloudReport', { url: '', token: '' });
}

export function setCloudReportConfig(cfg) {
  return setMeta('cloudReport', cfg);
}

export async function isCloudReportConfigured() {
  const cfg = await getCloudReportConfig();
  return Boolean(cfg?.url && cfg?.token);
}

async function postReport(reportText) {
  const cfg = await getCloudReportConfig();
  if (!cfg?.url || !cfg?.token) {
    const err = new Error('Хмарні звіти не налаштовані (Налаштування → Хмарні звіти)');
    err.code = 'NOT_CONFIGURED';
    throw err;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SEND_TIMEOUT_MS);
  try {
    // Без заголовків: тіло йде як text/plain — «простий» запит без CORS-preflight,
    // якого Apps Script Web App не вміє обробити (той самий принцип, що в Шопі).
    const res = await fetch(cfg.url, {
      method: 'POST',
      body: JSON.stringify({ token: cfg.token, locationName: CONFIG.CLUB_NAME, report: reportText }),
      signal: controller.signal
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || 'проксі відхилив запит');
    // Проксі завжди повертає ok:true, навіть якщо саму доставку в Telegram
    // не вдалося виконати (бот не налаштований, комусь із ALLOWED_USER_IDS
    // не доставлено тощо) —
    // статус лежить окремо в data.telegram. Без цієї перевірки невдала
    // доставка виглядає як успіх: звіт не йде в черзю на повтор.
    if (data.telegram && data.telegram !== 'sent') throw new Error(`Telegram: ${data.telegram}`);
    return data;
  } finally {
    clearTimeout(timer);
  }
}

function getQueuedReports() {
  try {
    const arr = JSON.parse(localStorage.getItem(REPORTS_KEY) || '[]');
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

function queueReport(text) {
  const queue = [...getQueuedReports(), text];
  localStorage.setItem(REPORTS_KEY, JSON.stringify(queue.slice(-MAX_QUEUED_REPORTS)));
}

// Best-effort відправка: закриття зміни (shifts.js) ніколи не чекає і не падає
// через мережу чи хмару — помилка йде в повернене значення, не кидається.
export async function trySendReport(reportText) {
  try {
    const data = await postReport(reportText);
    return { ok: true, telegram: data.telegram };
  } catch (e) {
    if (e.code !== 'NOT_CONFIGURED') queueReport(reportText);
    return { ok: false, error: e.message };
  }
}

// Повтор відкладених звітів у порядку виникнення — виклик при старті застосунку
// і на подію online (App.jsx).
export async function retryPendingReports() {
  if (!(await isCloudReportConfigured())) return;
  let queue = getQueuedReports();
  while (queue.length) {
    try {
      await postReport(queue[0]);
    } catch {
      break; // мережі досі немає — решта черги чекає наступної спроби
    }
    queue = queue.slice(1);
    localStorage.setItem(REPORTS_KEY, JSON.stringify(queue));
  }
}
