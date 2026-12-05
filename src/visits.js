// Життєвий цикл візиту: вхід, вихід, скасування входу, повернення візиту.
// Візит списується на вході (правило 3.2) — люди йдуть не відмічаючись.

import { CONFIG } from './config.js';
import { STORES, get, put, getAllByIndex, withTransaction, updateClient } from './db.js';
import { currentShiftId } from './shifts.js';

export function listOpenVisits() {
  return getAllByIndex(STORES.visits, 'open', 1);
}

export async function findOpenVisit(clientId) {
  const open = await getAllByIndex(STORES.visits, 'clientId', clientId);
  return open.find(v => v.checkOut === null) || null;
}

function hasCountedVisits(client) {
  return client.type === 'member' && client.subscription && client.subscription.visitsLeft !== null;
}

export async function checkIn(client) {
  const shiftId = await currentShiftId(); // до транзакції — див. db.js: withTransaction
  const visit = {
    id: crypto.randomUUID(),
    clientId: client.id,
    checkIn: Date.now(),
    checkOut: null,
    open: 1,
    autoClosed: false,
    subscriptionTitle: client.subscription ? client.subscription.title : '',
    clientType: client.type,
    shiftId // для звіту чергування (shifts.js) — не блокує вхід, якщо зміни нема
  };
  // Візит і списання з балансу — разом або ніяк; баланс — від свіжої копії
  // клієнта з бази (db.js: updateClient), не від об'єкта з екрана
  const saved = await withTransaction([STORES.visits, STORES.clients], async (t) => {
    await t.put(STORES.visits, visit);
    return updateClient(client.id, (c) => (hasCountedVisits(c)
      ? { subscription: { ...c.subscription, visitsLeft: c.subscription.visitsLeft - 1 } }
      : null), t);
  });
  Object.assign(client, saved);
  return visit;
}

export async function checkOut(visit) {
  visit.checkOut = Date.now();
  delete visit.open;
  await put(STORES.visits, visit);
  return visit;
}

// Чи ще діє вікно «Скасувати вхід» без режиму адміністратора
export function withinUndoWindow(visit, now = Date.now()) {
  return now - visit.checkIn <= CONFIG.UNDO_WINDOW_MIN * 60000;
}

// Чи ще діє вікно «Повернути візит» без режиму адміністратора
export function withinCheckOutUndoWindow(visit, now = Date.now()) {
  return visit.checkOut !== null && now - visit.checkOut <= CONFIG.UNDO_WINDOW_MIN * 60000;
}

// Скасування входу: візит видаляється (не компенсуючим записом — він ще «не відбувся»),
// списаний візит повертається на баланс. Після вікна — тільки з логуванням.
export async function cancelCheckIn(visit, { adminOverride = false } = {}) {
  if (!withinUndoWindow(visit) && !adminOverride) {
    throw new Error('Вікно скасування минуло — потрібен режим адміністратора');
  }
  // Видалення візиту, повернення на баланс і запис у журнал адміністратора —
  // в одній транзакції
  await withTransaction([STORES.visits, STORES.clients, STORES.meta], async (t) => {
    await t.remove(STORES.visits, visit.id);
    const client = await t.get(STORES.clients, visit.clientId);
    if (client && hasCountedVisits(client)) {
      client.subscription.visitsLeft += 1;
      await t.put(STORES.clients, client);
    }
    if (adminOverride) {
      await logAdminAction('cancel-visit', { visitId: visit.id, clientId: visit.clientId, checkIn: visit.checkIn }, t);
    }
  });
}

// Повернення візиту: скасовує помилковий вихід (картку зі входу випадково
// відсканували ще раз) — клієнт фізично лишався в залі. Баланс відвідувань
// не чіпаємо: він списується на вході, а не на виході.
export async function reopenVisit(visit, { adminOverride = false } = {}) {
  if (!withinCheckOutUndoWindow(visit) && !adminOverride) {
    throw new Error('Вікно скасування минуло — потрібен режим адміністратора');
  }
  const prevCheckOut = visit.checkOut;
  visit.checkOut = null;
  visit.open = 1;
  await put(STORES.visits, visit);
  if (adminOverride) {
    await logAdminAction('reopen-visit', { visitId: visit.id, clientId: visit.clientId, checkOut: prevCheckOut });
  }
  return visit;
}

// Журнал дій адміністратора поза звичайним потоком (вимога 3.2)
// t — транзакція виклику, якщо запис у журнал має йти разом з самою дією
async function logAdminAction(action, details, t = { get, put }) {
  const log = (await t.get(STORES.meta, 'adminLog'))?.value || [];
  log.push({ at: new Date().toISOString(), action, details });
  await t.put(STORES.meta, { key: 'adminLog', value: log });
}

// Автозакриття о CLOSE_TIME (правило 3.5): «хто зараз у залі» має бути
// правдивим, вчорашні привиди неприпустимі. Межа закриття рахується від
// календарного дня входу — так само коректно закриває і сьогоднішні
// відкриті візити, і ті, що лишились відкритими з минулих сеансів роботи
// застосунку (наприклад, якщо міні-ПК був вимкнений опівночі).
function closeBoundary(checkInTs) {
  const [h, m] = CONFIG.CLOSE_TIME.split(':').map(Number);
  const d = new Date(checkInTs);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), h, m, 0, 0).getTime();
}

export async function autoCloseStaleVisits(now = Date.now()) {
  const open = await listOpenVisits();
  let closed = 0;
  for (const v of open) {
    if (now >= closeBoundary(v.checkIn)) {
      // Тривалість не рахується — checkOut лишається null (правило 3.5)
      v.checkOut = null;
      v.autoClosed = true;
      delete v.open;
      await put(STORES.visits, v);
      closed++;
    }
  }
  return closed;
}
