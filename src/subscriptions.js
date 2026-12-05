// Продаж і заморозка абонементів (правила 3.4).

import { CONFIG } from './config.js';
import { STORES, put, getAll, getMeta, setMeta, withTransaction, updateClient } from './db.js';
import { toISODate, daysUntilExpiry, EXPIRY_REMINDER_DAYS } from './access.js';
import { currentShiftId } from './shifts.js';

export const DEFAULT_TRAINER_PRICE = 400;

export function addDays(iso, days) {
  const d = new Date(iso + 'T12:00:00');
  d.setDate(d.getDate() + days);
  return toISODate(d);
}

export function daysBetween(aISO, bISO) {
  return Math.round((Date.parse(bISO) - Date.parse(aISO)) / 86400000);
}

// Продаж: абонемент замінюється, оплата пишеться один раз і назавжди.
// endDate = start + days - 1: тариф на 30 днів діє 30 календарних днів включно.
// method — оплата одним способом ('cash'/'card'); або cashAmount+cardAmount —
// оплата двома способами одночасно (частина готівкою, частина карткою), сума
// яких має точно дорівнювати tariff.price. Той самий принцип, що createReceipt
// у сестринському проєкті (Геркулес Шоп, mini_shop_POS/src/db.js).
export async function sellSubscription(client, tariff, { startDate, method, cashAmount, cardAmount, note = '' }) {
  const split = cashAmount != null || cardAmount != null;
  let cash, card;
  if (split) {
    cash = Math.round(Number(cashAmount) || 0);
    card = Math.round(Number(cardAmount) || 0);
    if (cash < 0 || card < 0) throw new Error('Суми оплати не можуть бути від\'ємними');
    if (cash + card !== tariff.price) {
      throw new Error(`Сума оплати (${cash + card} ₴) не збігається з ціною (${tariff.price} ₴)`);
    }
  } else {
    cash = method === 'card' ? 0 : tariff.price;
    card = method === 'card' ? tariff.price : 0;
  }

  const paymentId = crypto.randomUUID();
  const shiftId = await currentShiftId(); // до транзакції — див. db.js: withTransaction
  const subscription = {
    tariffId: tariff.id,
    title: tariff.title,
    startDate,
    endDate: addDays(startDate, tariff.days - 1),
    visitsTotal: tariff.visits,
    visitsLeft: tariff.visits,
    freeze: { active: false, since: null, reason: null, daysUsed: 0 },
    // Якою оплатою куплено — скасування саме цієї оплати (payments.js:
    // cancelPayment) анулює абонемент, а скасування старішої — ні.
    paymentId
  };
  const payment = {
    id: paymentId,
    clientId: client.id,
    date: new Date().toISOString(),
    amount: tariff.price,
    // method лишається для сумісності зі старими записами/фільтрами — 'split',
    // коли оплата пройшла двома способами одночасно (див. cashAmount/cardAmount).
    method: cash > 0 && card > 0 ? 'split' : (card > 0 ? 'card' : 'cash'),
    cashAmount: cash,
    cardAmount: card,
    item: tariff.title,
    tariffId: tariff.id,
    note,
    shiftId // для звіту чергування (shifts.js) — не блокує продаж, якщо зміни нема
  };
  // Абонемент і оплата — разом або ніяк (інакше збій між записами давав
  // абонемент без оплати)
  // Клієнт — свіжа копія з бази (db.js: updateClient), а не об'єкт з екрана
  const saved = await withTransaction([STORES.clients, STORES.payments], async (t) => {
    const updated = await updateClient(client.id, () => ({ subscription }), t);
    await t.put(STORES.payments, payment);
    return updated;
  });
  Object.assign(client, saved);
  return payment;
}

// Виправлення вже проданого абонемента (помилка касира при продажу: не той
// тариф, дата, залишок візитів) — на відміну від Payment/Visit, підписка
// не історичний запис, а поточний стан клієнта, тому редагується напряму.
// Усі зміни клієнта нижче — через updateClient (db.js): рахуються від свіжої
// копії з бази, а не від об'єкта, який міг довго висіти на екрані; потім
// об'єкт екрана оновлюється (Object.assign), щоб показ одразу був правдивий.
export async function editSubscription(client, { title, startDate, endDate, visitsTotal, visitsLeft }) {
  const saved = await updateClient(client.id, (c) => {
    if (!c.subscription) throw new Error('Немає абонемента');
    return { subscription: { ...c.subscription, title, startDate, endDate, visitsTotal, visitsLeft } };
  });
  Object.assign(client, saved);
  return saved.subscription;
}

// Скільки днів заморозки ще доступно (для причин, крім служби)
export function freezeAllowance(sub) {
  return CONFIG.MAX_FREEZE_DAYS - (sub.freeze.daysUsed || 0);
}

export async function freezeSubscription(client, reason) {
  const saved = await updateClient(client.id, (c) => {
    const sub = c.subscription;
    if (!sub) throw new Error('Немає абонемента');
    if (sub.freeze.active) throw new Error('Абонемент уже заморожено');
    if (reason !== 'service' && freezeAllowance(sub) <= 0) {
      throw new Error(`Ліміт заморозки (${CONFIG.MAX_FREEZE_DAYS} дн.) вичерпано`);
    }
    return { subscription: { ...sub, freeze: { ...sub.freeze, active: true, since: toISODate(new Date()), reason } } };
  });
  Object.assign(client, saved);
}

// Розморозка: endDate подовжується на зараховані дні.
// Служба — без ліміту (ветеранська умова); інші причини — в межах MAX_FREEZE_DAYS
// сумарно на абонемент, дні понад ліміт не зараховуються.
export async function unfreezeSubscription(client) {
  let credited = 0;
  const saved = await updateClient(client.id, (c) => {
    const sub = c.subscription;
    if (!sub || !sub.freeze.active) throw new Error('Абонемент не заморожено');
    const frozenDays = Math.max(daysBetween(sub.freeze.since, toISODate(new Date())), 0);
    credited = sub.freeze.reason === 'service'
      ? frozenDays
      : Math.min(frozenDays, freezeAllowance(sub));
    const daysUsed = (sub.freeze.daysUsed || 0) + (sub.freeze.reason !== 'service' ? credited : 0);
    return {
      subscription: {
        ...sub,
        endDate: addDays(sub.endDate, credited),
        freeze: { ...sub.freeze, active: false, since: null, reason: null, daysUsed }
      }
    };
  });
  Object.assign(client, saved);
  return credited;
}

// Пакет персональних тренувань — окрема послуга поза клубним абонементом
// (client.subscription): не дає доступу в зал і не продовжує/замінює його,
// а лише рахує куплені/використані заняття з тренером. Ціна за заняття
// зберігається в meta (а не в CONFIG), щоб адміністратор міняв її з Налаштувань
// без правки коду; кількість занять щоразу вказується при продажу.
export async function getTrainerPrice() {
  return getMeta('trainerPrice', DEFAULT_TRAINER_PRICE);
}

export async function setTrainerPrice(price) {
  const p = Math.round(Number(price) || 0);
  if (p < 0) throw new Error('Ціна не може бути відʼємною');
  await setMeta('trainerPrice', p);
  return p;
}

// ── Реєстр тренерів ──
// Окремий стор (не client.type — той видалений): потрібен саме список імен
// для випадаючого списку при продажу занять і стабільний id для обліку зп
// (лог trainerSessions прив'язаний до id, а не до імені, щоб перейменування
// тренера не «губило» історію).
export async function getTrainers() {
  return getAll(STORES.trainers);
}

export async function addTrainer(name) {
  const trimmed = (name ?? '').trim();
  if (!trimmed) throw new Error('Вкажіть імʼя тренера');
  const trainer = { id: crypto.randomUUID(), name: trimmed, archivedAt: null, createdAt: new Date().toISOString() };
  await put(STORES.trainers, trainer);
  return trainer;
}

async function requireTrainer(id) {
  const trainers = await getAll(STORES.trainers);
  const trainer = trainers.find((t) => t.id === id);
  if (!trainer) throw new Error('Тренера не знайдено');
  return trainer;
}

export async function renameTrainer(id, name) {
  const trimmed = (name ?? '').trim();
  if (!trimmed) throw new Error('Вкажіть імʼя тренера');
  const trainer = await requireTrainer(id);
  const updated = { ...trainer, name: trimmed };
  await put(STORES.trainers, updated);
  return updated;
}

export async function setTrainerArchived(id, archived) {
  const trainer = await requireTrainer(id);
  const updated = { ...trainer, archivedAt: archived ? new Date().toISOString() : null };
  await put(STORES.trainers, updated);
  return updated;
}

// Скільки занять кожен тренер провів за місяць (monthISO 'YYYY-MM') — джерело
// для розрахунку зарплати (TrainersScreen.jsx). Рахується з логу trainerSessions,
// куди запис пишеться одразу при продажу (sellTrainerPackage/creditTrainerPackage)
// — а не з фактичного відвідування — і не враховує скасовані (cancelledAt —
// cancelTrainerSessions/debitTrainerPackage).
export async function getTrainerMonthlyStats(monthISO = new Date().toISOString().slice(0, 7)) {
  const [trainers, log] = await Promise.all([getAll(STORES.trainers), getAll(STORES.trainerSessions)]);
  return trainers
    .map((t) => ({
      ...t,
      count: log.filter((l) => l.trainerId === t.id && !l.cancelledAt && l.date.slice(0, 7) === monthISO).length
    }))
    .sort((a, b) => a.name.localeCompare(b.name, 'uk'));
}

// Картка тренера (TrainerCard.jsx): детальна розбивка зарахованих (нескасованих)
// занять по клієнтах — за місяць, якщо передано monthISO, інакше за весь час.
// Дозволяє порахувати «скільки проведено і з ким», а clientId у кожному рядку —
// щоб з картки тренера можна було відкрити клієнта чи скасувати його заняття
// (cancelTrainerSessions(client, n, trainerId)).
export async function getTrainerClientBreakdown(trainerId, monthISO = null) {
  const log = await getAll(STORES.trainerSessions);
  const active = log.filter((l) => l.trainerId === trainerId && !l.cancelledAt && (!monthISO || l.date.slice(0, 7) === monthISO));
  const byClient = new Map();
  for (const l of active) {
    const entry = byClient.get(l.clientId) || { clientId: l.clientId, clientName: l.clientName, count: 0, lastDate: l.date };
    entry.count += 1;
    if (l.date > entry.lastDate) entry.lastDate = l.date;
    byClient.set(l.clientId, entry);
  }
  return [...byClient.values()].sort((a, b) => b.count - a.count || a.clientName.localeCompare(b.clientName, 'uk'));
}

// Зарахування тренеру відбувається одразу при продажу (sellTrainerPackage) —
// цей запис у trainerSessions лише СКАСОВУЄ N (найновіших) уже зарахованих
// занять клієнта з конкретним тренером: адмін/тренер каже «ці заняття не
// рахувати» (помилка продажу, домовились по-іншому тощо). Знімає їх зі
// статистики зарплати (getTrainerMonthlyStats: !cancelledAt) і одночасно
// зменшує ОБИДВА sessionsTotal/sessionsLeft клієнта — на відміну від
// debitTrainerPackage (скасування конкретного платежу), тут не прив'язано
// до одного платежу: клієнт міг купувати заняття в цього тренера кількома
// платежами (вони зливаються в один пул), тому скасовуються найновіші N
// незалежно від того, яким платежем вони куплені.
// trainerId — необов'язковий: за замовчуванням поточний тренер пакета
// клієнта, але можна вказати явно (картка тренера), щоб скасувати заняття
// з тренером, з яким клієнт уже не працює (trainerId пакета змінився).
export async function cancelTrainerSessions(client, count, trainerId) {
  const n = Math.round(Number(count));
  if (!n || n < 1) throw new Error('Вкажіть кількість тренувань (мінімум 1)');
  // Лог зарплати і рахунок клієнта — в одній транзакції; перевірки — за
  // свіжою копією клієнта з бази, а не за об'єктом з екрана
  const saved = await withTransaction([STORES.clients, STORES.trainerSessions], async (t) => {
    const fresh = await t.get(STORES.clients, client.id);
    const pkg = fresh?.trainerPackage;
    if (!pkg) throw new Error('Немає пакету тренувань');
    if (n > pkg.sessionsLeft) throw new Error('Недостатньо занять на рахунку клієнта');
    const tId = trainerId || pkg.trainerId;
    const log = await t.getAll(STORES.trainerSessions);
    const active = log
      .filter((l) => l.trainerId === tId && l.clientId === client.id && !l.cancelledAt)
      .sort((a, b) => b.date.localeCompare(a.date));
    if (n > active.length) throw new Error(`Зараховано лише ${active.length} тренувань з цим тренером, які ще не скасовано`);
    for (const l of active.slice(0, n)) await t.put(STORES.trainerSessions, { ...l, cancelledAt: new Date().toISOString() });
    const updated = { ...fresh, trainerPackage: { ...pkg, sessionsTotal: pkg.sessionsTotal - n, sessionsLeft: pkg.sessionsLeft - n } };
    await t.put(STORES.clients, updated);
    return updated;
  });
  Object.assign(client, saved);
  return n;
}

// Оплату за пакет тренувань (SalesScreen: cancelPayment) можна скасувати
// лише поки на рахунку клієнта залишилось досить нескасованих занять, щоб
// покрити цю покупку (sessionsLeft >= sessions). Заодно (best-effort, не
// строго — trainerId переданий з платежу) анулює стільки ж найновіших
// записів у trainerSessions, щоб зарплата тренера не рахувала скасовану
// покупку; якщо записів менше (старий пакет, куплений ще до автоматичного
// зарахування) — не заважає скасувати сам платіж.
// t — транзакція виклику (payments.js: cancelPayment пише ще й оплату в
// тій самій транзакції); без t — власна транзакція.
export async function debitTrainerPackage(client, sessions, trainerId, t) {
  if (!t) return withTransaction([STORES.clients, STORES.trainerSessions], (tt) => debitTrainerPackage(client, sessions, trainerId, tt));
  const pkg = client.trainerPackage;
  if (!pkg || pkg.sessionsLeft < sessions) throw new Error('Недостатньо занять на рахунку клієнта для скасування');
  if (trainerId) {
    const log = await t.getAll(STORES.trainerSessions);
    const active = log
      .filter((l) => l.trainerId === trainerId && l.clientId === client.id && !l.cancelledAt)
      .sort((a, b) => b.date.localeCompare(a.date));
    for (const l of active.slice(0, sessions)) await t.put(STORES.trainerSessions, { ...l, cancelledAt: new Date().toISOString() });
  }
  client.trainerPackage = { ...pkg, sessionsTotal: pkg.sessionsTotal - sessions, sessionsLeft: pkg.sessionsLeft - sessions };
  await t.put(STORES.clients, client);
}

// Відновлення раніше скасованої оплати (SalesScreen: restorePayment) —
// повертає ту саму кількість занять назад у пакет і знову зараховує їх
// тренеру (нові записи в trainerSessions — старі, скасовані, лишаються
// в лозі як слід, симетрично до sellTrainerPackage).
// t — як у debitTrainerPackage (payments.js: restorePayment).
export async function creditTrainerPackage(client, sessions, trainerId, t) {
  if (!t) {
    return withTransaction([STORES.clients, STORES.trainerSessions, STORES.trainers], (tt) => creditTrainerPackage(client, sessions, trainerId, tt));
  }
  const pkg = client.trainerPackage || {
    sessionsTotal: 0, sessionsLeft: 0, pricePerSession: 0, trainerId: null, trainerName: null, purchasedAt: new Date().toISOString()
  };
  client.trainerPackage = { ...pkg, sessionsTotal: pkg.sessionsTotal + sessions, sessionsLeft: pkg.sessionsLeft + sessions };
  await t.put(STORES.clients, client);
  if (trainerId) {
    const trainer = await t.get(STORES.trainers, trainerId);
    await logTrainerSessions(t, { trainerId, trainerName: trainer?.name || null, clientId: client.id, clientName: client.name, count: sessions });
  }
}

// ТИМЧАСОВО: пряме редагування кількості занять у пакеті (виправити помилково
// введену кількість) — в обхід звичайного шляху через продаж/скасування
// проведення. Прибрати, коли поточні розбіжності в залишках буде виправлено.
export async function editTrainerPackage(client, { sessionsTotal, sessionsLeft }) {
  const total = Math.round(Number(sessionsTotal));
  const left = Math.round(Number(sessionsLeft));
  if (!Number.isFinite(total) || total < 0) throw new Error('Некоректна кількість занять');
  if (!Number.isFinite(left) || left < 0 || left > total) throw new Error('Залишок має бути від 0 до загальної кількості');
  const saved = await updateClient(client.id, (c) => {
    if (!c.trainerPackage) throw new Error('Немає пакету тренувань');
    return { trainerPackage: { ...c.trainerPackage, sessionsTotal: total, sessionsLeft: left } };
  });
  Object.assign(client, saved);
  return saved.trainerPackage;
}

// Пише count записів у trainerSessions — «зарахування» тренеру (джерело
// getTrainerMonthlyStats і картки тренера). Викликається одразу при продажу
// (sellTrainerPackage) та при відновленні скасованої оплати
// (creditTrainerPackage) — в обох випадках заняття вважається зарахованим
// одразу після опрацювання платежу, без окремого підтвердження проведення.
async function logTrainerSessions(t, { trainerId, trainerName, clientId, clientName, count }) {
  const now = new Date().toISOString();
  for (let i = 0; i < count; i++) {
    await t.put(STORES.trainerSessions, {
      id: crypto.randomUUID(), trainerId, trainerName, clientId, clientName, date: now
    });
  }
}

// Продаж: якщо пакет уже є, нові заняття додаються до залишку (а не заміняють
// його) — на відміну від sellSubscription, де новий тариф заміняє попередній.
// trainerId — обов'язково: до якого конкретно тренера куплено заняття
// (у пулі показується останній; ім'я в оплаті (item) лишається назавжди).
// Усі count занять зараховуються тренеру ОДРАЗУ (лог trainerSessions) —
// без окремого підтвердження проведення; якщо частина не відбудеться,
// адмін/тренер скасовує потрібну кількість (cancelTrainerSessions) з картки
// клієнта чи картки тренера, або скасовує сам платіж (SalesScreen).
export async function sellTrainerPackage(client, { sessions, pricePerSession, trainerId, method, cashAmount, cardAmount, note = '' }) {
  const count = Math.round(Number(sessions));
  if (!count || count < 1) throw new Error('Вкажіть кількість тренувань (мінімум 1)');
  if (!trainerId) throw new Error('Оберіть тренера');
  const trainer = await requireTrainer(trainerId);
  const perSession = Math.round(Number(pricePerSession) || 0);
  const total = perSession * count;

  const split = cashAmount != null || cardAmount != null;
  let cash, card;
  if (split) {
    cash = Math.round(Number(cashAmount) || 0);
    card = Math.round(Number(cardAmount) || 0);
    if (cash < 0 || card < 0) throw new Error('Суми оплати не можуть бути від\'ємними');
    if (cash + card !== total) {
      throw new Error(`Сума оплати (${cash + card} ₴) не збігається з ціною (${total} ₴)`);
    }
  } else {
    cash = method === 'card' ? 0 : total;
    card = method === 'card' ? total : 0;
  }

  const shiftId = await currentShiftId(); // до транзакції — див. db.js: withTransaction

  const payment = {
    id: crypto.randomUUID(),
    clientId: client.id,
    date: new Date().toISOString(),
    amount: total,
    method: cash > 0 && card > 0 ? 'split' : (card > 0 ? 'card' : 'cash'),
    cashAmount: cash,
    cardAmount: card,
    item: `Тренер ${trainer.name} (${count} трен. × ${fmtMoneyPlain(perSession)} ₴)`,
    // trainerId+sessions — не для показу, а щоб скасування оплати (SalesScreen)
    // могло знайти й анулювати відповідну кількість занять у trainerSessions
    // (debitTrainerPackage) замість того, щоб вони й далі рахувались у зп
    // тренера попри скасовану оплату.
    trainerId: trainer.id,
    sessions: count,
    note,
    shiftId
  };
  // Пакет клієнта, оплата й зарахування тренеру — разом або ніяк
  // Залишок рахується від свіжої копії клієнта з бази (updateClient) — інакше
  // два продажі з тієї самої відкритої картки «з'їли» б заняття першого
  const saved = await withTransaction([STORES.clients, STORES.payments, STORES.trainerSessions], async (t) => {
    const updated = await updateClient(client.id, (c) => ({
      trainerPackage: {
        sessionsTotal: (c.trainerPackage?.sessionsTotal || 0) + count,
        sessionsLeft: (c.trainerPackage?.sessionsLeft || 0) + count,
        pricePerSession: perSession,
        trainerId: trainer.id,
        trainerName: trainer.name,
        purchasedAt: new Date().toISOString()
      }
    }), t);
    await t.put(STORES.payments, payment);
    await logTrainerSessions(t, { trainerId: trainer.id, trainerName: trainer.name, clientId: client.id, clientName: client.name, count });
    return updated;
  });
  Object.assign(client, saved);
  return payment;
}

function fmtMoneyPlain(n) {
  return Math.round(Number(n) || 0).toLocaleString('uk-UA');
}

// Клієнти, чий абонемент закінчується найближчими днями — список для дзвінків
// адміністратора (нагадування при скануванні картки в DeskScreen і банер
// «Всіх сповіщено» після відкриття зміни). Найближчі за терміном — першими.
export async function getExpiringSoonClients(days = EXPIRY_REMINDER_DAYS, now = new Date()) {
  const clients = await getAll(STORES.clients);
  return clients
    .filter((c) => c.type === 'member' && !c.archivedAt)
    .map((c) => ({ client: c, daysLeft: daysUntilExpiry(c, now) }))
    .filter(({ daysLeft }) => daysLeft !== null && daysLeft <= days)
    .sort((a, b) => a.daysLeft - b.daysLeft)
    .map(({ client, daysLeft }) => ({
      id: client.id,
      name: client.name,
      phone: client.phone,
      endDate: client.subscription.endDate,
      daysLeft
    }));
}

// Банер нагадування на стійці прив'язаний до конкретної зміни (не до дня чи
// глобально) — нова зміна завжди починається з видимим нагадуванням, навіть
// якщо список тих самих клієнтів не змінився з учора.
export async function isExpiryReminderDismissed(shiftId) {
  if (!shiftId) return true;
  return (await getMeta('expiryReminderDismissedShiftId')) === shiftId;
}

export function dismissExpiryReminder(shiftId) {
  return setMeta('expiryReminderDismissedShiftId', shiftId);
}

export const FREEZE_REASONS = {
  service: 'На службі',
  injury: 'Травма',
  other: 'Інше'
};
