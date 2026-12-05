// Зміни (чергування адміністратора/рецепціоніста) — облік і звітність.
//
// Гейт допуску (ShiftGate.jsx/App.jsx): поки зміну не відкрито явно, стійка
// (допуск за карткою) не рендериться — «хто на зміні» запитується перед
// стартом роботи. Прив'язка Payment/Visit до того, хто чергував, і зведений
// звіт при закритті — хто, коли, скільки візитів і оплат (готівка/картка)
// відбулось за цей час.
//
// Перерахунок готівки — той самий принцип, що в сестринському проєкті
// (Геркулес Шоп, mini_shop_POS/src/db.js: openShift/closeShiftLocal):
// openingCash фіксується на вході, expectedCash = openingCash + готівковий
// виторг рахується при закритті, countedCash — те, що фактично нарахував
// той, хто закриває. Δ (розбіжність) видно в Налаштуваннях і в Telegram-звіті
// (cloud.js). Автозакриття системою (забули закрити) countedCash не питає —
// лишається null, як і в Шопі.

import { CONFIG } from './config.js';
import { STORES, get, getAll, getAllByIndex, put, getMeta, setMeta } from './db.js';
import { trySendReport, formatShiftCloseReport } from './cloud.js';
import { cancelledPaymentIds } from './utils.js';

export async function getCurrentShift() {
  const all = await getAll(STORES.shifts);
  return all.find((s) => !s.closedAt) || null;
}

export async function getStaffList() {
  return getMeta('staffList', []);
}

export async function addStaffName(name) {
  const trimmed = (name ?? '').trim();
  if (!trimmed) throw new Error('Вкажіть ім\'я');
  const list = await getStaffList();
  if (list.includes(trimmed)) return list;
  const updated = [...list, trimmed];
  await setMeta('staffList', updated);
  return updated;
}

export async function renameStaffName(oldName, newName) {
  const trimmed = (newName ?? '').trim();
  if (!trimmed) throw new Error('Вкажіть ім\'я');
  const list = await getStaffList();
  if (trimmed !== oldName && list.includes(trimmed)) throw new Error('Такий співробітник вже є');
  const updated = list.map((n) => (n === oldName ? trimmed : n));
  await setMeta('staffList', updated);
  return updated;
}

export async function removeStaffName(name) {
  const list = await getStaffList();
  const updated = list.filter((n) => n !== name);
  await setMeta('staffList', updated);
  return updated;
}

// Підсумок зміни: візити й оплати, прив'язані до неї за shiftId (currentShiftId()
// у visits.js/subscriptions.js виставляє це поле в момент створення запису).
// Експортується окремо від closeRecord, щоб екран закриття міг показати
// попередній підсумок (і очікувану готівку) ще ДО фактичного закриття зміни.
// asOf (мс) — рахувати так, як було на цей момент: записи, створені пізніше
// (напр. скасування цієї оплати вже в наступній зміні), не враховуються.
// Потрібно для перерахунку вже закритої зміни (recalcClosedShift).
export async function summarize(shift, { asOf = null } = {}) {
  const [visits, rawShiftPayments, rawAllPayments, trainers] = await Promise.all([
    getAllByIndex(STORES.visits, 'shiftId', shift.id),
    getAllByIndex(STORES.payments, 'shiftId', shift.id),
    getAll(STORES.payments),
    getAll(STORES.trainers)
  ]);
  const inTime = (p) => asOf === null || Date.parse(p.date) <= asOf;
  const shiftPayments = rawShiftPayments.filter(inTime);
  const allPayments = rawAllPayments.filter(inTime);

  // Продажі зміни: скасовані оплати цієї зміни не рахуються зовсім — ні сума,
  // ні кількість, ні компенсуючі записи до них (payments.js). Стан («скасовано
  // й не відновлено») визначається по ВСІХ платежах, ланцюжок скасування/
  // відновлення може бути будь-якої довжини (utils.js). Виправлення оплат з
  // минулих змін рахуються окремо — corrections нижче.
  const cancelledIds = cancelledPaymentIds(allPayments);
  const counted = shiftPayments.filter((p) => !p.reversalOf && !cancelledIds.has(p.id));

  // cashAmount/cardAmount — платежі після впровадження розділеної оплати;
  // старі записи (лише method+amount) рахуються цілком одним способом.
  // Компенсуючі записи мають від'ємні суми (скасування) або додатні (відновлення).
  const cashOf = (p) => p.cashAmount ?? (p.method === 'cash' ? p.amount : 0);
  const cardOf = (p) => p.cardAmount ?? (p.method === 'card' ? p.amount : 0);
  const cashTotal = counted.reduce((sum, p) => sum + cashOf(p), 0);
  const cardTotal = counted.reduce((sum, p) => sum + cardOf(p), 0);

  // Виправлення оплат з МИНУЛИХ змін (скасування чи відновлення, проведене в
  // цю зміну, а сама оплата — з іншої, вже закритої). Та зміна вже закрита і
  // її звіт надіслано — тож рух грошей (повернення клієнту чи повторна оплата)
  // відбувається зараз, у цій касі, і має впливати на «має бути в касі».
  // Виправлення в межах тієї ж зміни сюди не входять — там оплата просто не
  // рахується в counted (вище).
  const byId = new Map(allPayments.map((p) => [p.id, p]));
  const rootOf = (p) => {
    const seen = new Set();
    let cur = p;
    while (cur.reversalOf && byId.has(cur.reversalOf) && !seen.has(cur.id)) {
      seen.add(cur.id);
      cur = byId.get(cur.reversalOf);
    }
    return cur;
  };
  const corrections = shiftPayments.filter((p) => p.reversalOf && rootOf(p).shiftId !== shift.id);
  const correctionCash = corrections.reduce((sum, p) => sum + cashOf(p), 0);
  const correctionCard = corrections.reduce((sum, p) => sum + cardOf(p), 0);

  // Покупка абонемента (tariffId ставить лише sellSubscription, на відміну
  // від пакета тренера) — окремо від простого візиту за вже придбаним
  // абонементом: клієнт, що сьогодні ж купив абонемент, у «простих» візитах
  // більше не рахується.
  const subscriptionSales = counted.filter((p) => p.tariffId);
  const buyerIds = new Set(subscriptionSales.map((p) => p.clientId));
  const plainVisitCount = visits.filter((v) => !buyerIds.has(v.clientId)).length;

  // Персональні тренування за зміну по тренерах (Telegram-звіт: «Зоряна
  // 1 тренування, Маргарита 2 тренування»). Джерело — ті самі нескасовані
  // оплати пакетів тренера, що й у сумах звіту (заняття зараховуються тренеру
  // одразу при продажі — subscriptions.js: sellTrainerPackage). Ім'я — поточне
  // з реєстру тренерів; якщо тренера вже немає — з назви позиції в оплаті.
  const trainerNames = new Map(trainers.map((t) => [t.id, t.name]));
  const byTrainer = new Map();
  for (const p of counted) {
    if (!p.trainerId || !p.sessions) continue;
    const name = trainerNames.get(p.trainerId) || /^Тренер (.+?) \(/.exec(p.item || '')?.[1] || 'Тренер';
    const entry = byTrainer.get(p.trainerId) || { name, sessions: 0 };
    entry.sessions += p.sessions;
    byTrainer.set(p.trainerId, entry);
  }
  const trainerSessions = [...byTrainer.values()].sort((a, b) => a.name.localeCompare(b.name, 'uk'));

  return {
    trainerSessions,
    visitCount: visits.length,
    plainVisitCount,
    subscriptionSaleCount: subscriptionSales.length,
    subscriptionSaleTotal: subscriptionSales.reduce((sum, p) => sum + p.amount, 0),
    paymentCount: counted.length,
    cashTotal,
    cardTotal,
    total: cashTotal + cardTotal,
    correctionCount: corrections.length,
    correctionCash,
    correctionCard,
    correctionTotal: correctionCash + correctionCard
  };
}

// Скільки готівки має бути в касі: розмінна + готівкові продажі зміни +
// готівкова частина виправлень оплат з минулих змін (повернення — мінус).
export function expectedCashFor(shift, stats) {
  return (shift.openingCash ?? 0) + stats.cashTotal + (stats.correctionCash ?? 0);
}

async function closeRecord(shift, closedBy, countedCash = null) {
  const stats = await summarize(shift);
  const expectedCash = expectedCashFor(shift, stats);
  const closed = {
    ...shift,
    closedAt: Date.now(),
    closedBy,
    ...stats,
    expectedCash,
    countedCash: countedCash === null ? null : Math.round(Number(countedCash) || 0)
  };
  await put(STORES.shifts, closed);
  // Звіт у Telegram (cloud.js) — best effort, не чекаємо і не блокуємо закриття
  // зміни. Єдина точка виклику охоплює всі шляхи закриття: явне, автозакриття
  // о CLOSE_TIME і автозакриття забутої зміни при відкритті нової.
  trySendReport(formatShiftCloseReport(closed));
  return closed;
}

// Перерахунок уже закритої зміни після виправлення оплати в ній (зараз —
// спосіб оплати, payments.js: changePaymentMethod). Стан рахується на момент
// закриття (asOf), тож пізніші скасування не «переносяться» назад — вони вже
// враховані як виправлення в тих змінах, де їх провели. Порахована готівка
// (countedCash) лишається як є, перераховується лише очікувана — розбіжність
// стає правдивою. Якщо суми не змінились — нічого не пише й не шле.
// Повертає оновлений запис зміни або null.
export async function recalcClosedShift(shiftId) {
  const shift = shiftId ? await get(STORES.shifts, shiftId) : null;
  if (!shift || !shift.closedAt) return null;
  const stats = await summarize(shift, { asOf: shift.closedAt });
  const updated = { ...shift, ...stats, expectedCash: expectedCashFor(shift, stats) };
  const moneyKeys = ['cashTotal', 'cardTotal', 'correctionCash', 'correctionCard', 'expectedCash'];
  if (moneyKeys.every((k) => (updated[k] ?? 0) === (shift[k] ?? 0))) return null;
  updated.editedAt = Date.now();
  await put(STORES.shifts, updated);
  trySendReport(formatShiftCloseReport(updated));
  return updated;
}

// Відкриває зміну. Якщо існує незакрита стара зміна (забули закрити) —
// спочатку закриває її від імені системи. Повертає { shift, autoClosed }.
// openingCash — розмінна готівка в касі на початку зміни (₴).
export async function openShift(staff, openingCash = 0) {
  const name = (staff ?? '').trim();
  if (!name) throw new Error('Вкажіть, хто відкриває зміну');
  const opening = Math.round(Number(openingCash) || 0);
  if (opening < 0) throw new Error('Розмінна готівка не може бути від\'ємною');

  const stale = await getCurrentShift();
  const autoClosed = stale ? await closeRecord(stale, 'system') : null;

  const shift = {
    id: crypto.randomUUID(),
    staff: name,
    openedAt: Date.now(),
    closedAt: null,
    closedBy: null,
    visitCount: 0,
    paymentCount: 0,
    openingCash: opening,
    cashTotal: 0,
    cardTotal: 0,
    countedCash: null,
    expectedCash: null,
    total: 0
  };
  await put(STORES.shifts, shift);
  return { shift, autoClosed };
}

// countedCash — готівка, яку фактично нарахували в касі при закритті (null —
// перерахунок не проводився, напр. автозакриття системою).
export async function closeCurrentShift(closedBy = 'staff', countedCash = null) {
  const open = await getCurrentShift();
  if (!open) return null;
  return closeRecord(open, closedBy, countedCash);
}

// Прив'язка нового Payment/Visit до відкритої зміни (checkIn()/sellSubscription()) —
// немає відкритої зміни, shiftId лишається undefined, створення запису це не блокує.
export async function currentShiftId() {
  const shift = await getCurrentShift();
  return shift ? shift.id : undefined;
}

// Автозакриття о CLOSE_TIME — той самий принцип і та сама межа доби, що для
// візитів (visits.js: closeBoundary), щоб «хто чергував сьогодні» не тягнулось
// у наступний робочий день.
function closeBoundary(openedAt) {
  const [h, m] = CONFIG.CLOSE_TIME.split(':').map(Number);
  const d = new Date(openedAt);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), h, m, 0, 0).getTime();
}

export async function autoCloseStaleShift(now = Date.now()) {
  const open = await getCurrentShift();
  if (!open || now < closeBoundary(open.openedAt)) return null;
  return closeRecord(open, 'system');
}

// Останні N закритих змін (найновіші перші) — для звіту в Налаштуваннях.
export async function getRecentClosedShifts(limit = 10) {
  const all = await getAll(STORES.shifts);
  return all
    .filter((s) => s.closedAt)
    .sort((a, b) => b.closedAt - a.closedAt)
    .slice(0, limit);
}
