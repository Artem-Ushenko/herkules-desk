// Скасування й відновлення оплат (екран «Продажі»). Історичні записи не
// редагуються (розділ 2): і скасування, і відновлення — це новий компенсуючий
// запис з reversalOf = id запису, який він компенсує. Ланцюжок може бути
// довільної довжини: оплата ← скасування ← відновлення ← скасування ← …
// (стан рахує utils.js: cancelledPaymentIds).
//
// Разом з грошима скасування прибирає й те, що за них куплено:
// - пакет тренера — заняття списуються з рахунку клієнта і знімаються з
//   зарплати тренера (subscriptions.js: debitTrainerPackage);
// - абонемент — анулюється, якщо клієнт має саме той абонемент, що куплений
//   цією оплатою (subscriptionBelongsToPayment). Знімок анульованого
//   абонемента зберігається в записі скасування (revokedSubscription), щоб
//   відновлення оплати повернуло його в тому ж стані.

import { STORES, put, withTransaction } from './db.js';
import { currentShiftId, recalcClosedShift } from './shifts.js';
import { debitTrainerPackage, creditTrainerPackage } from './subscriptions.js';
import { paymentSplit } from './utils.js';

// Чи поточний абонемент клієнта куплений саме цією оплатою (або записом
// відновлення, що її повернув). Абонементи, продані після впровадження зв'язку,
// мають subscription.paymentId. Для старіших (без paymentId): той самий тариф,
// і ця оплата — найновіша чинна оплата абонемента цього клієнта; старіша
// оплата абонемент, який уже замінено новим, не чіпає.
export function subscriptionBelongsToPayment(client, payment, allPayments) {
  const sub = client?.subscription;
  if (!sub || !payment.tariffId || payment.amount <= 0) return false;
  if (sub.paymentId) return sub.paymentId === payment.id;
  if (sub.tariffId !== payment.tariffId) return false;
  const reversed = new Set(allPayments.map((p) => p.reversalOf).filter(Boolean));
  const latest = allPayments
    .filter((p) => p.clientId === client.id && p.tariffId && p.amount > 0 && !reversed.has(p.id))
    .sort((a, b) => b.date.localeCompare(a.date))[0];
  return latest?.id === payment.id;
}

// Виправлення способу оплати (касир натиснув не той варіант): єдина правка
// історичного запису, яку дозволено. Сума не змінюється — лише розподіл
// готівка/картка; знак береться з самої оплати (скасування — від'ємні).
// Якщо оплата належить уже закритій зміні — зміна перераховується, і в
// Telegram іде виправлений звіт (shifts.js: recalcClosedShift).
// Повертає { payment, shift } — shift не null, якщо закриту зміну перераховано.
export async function changePaymentMethod(p, cashAmount, cardAmount) {
  const target = Math.abs(p.amount);
  const sign = p.amount < 0 ? -1 : 1;
  const cash = Math.round(Number(cashAmount) || 0);
  const card = Math.round(Number(cardAmount) || 0);
  if (cash < 0 || card < 0 || cash + card !== target) {
    throw new Error(`Сума готівки й картки має дорівнювати ${target} ₴`);
  }
  const payment = {
    ...p,
    method: cash > 0 && card > 0 ? 'split' : (card > 0 ? 'card' : 'cash'),
    cashAmount: sign * cash,
    cardAmount: sign * card
  };
  await put(STORES.payments, payment);
  const shift = await recalcClosedShift(p.shiftId);
  return { payment, shift };
}

// Компенсуючий запис переносить розбивку готівка/картка з протилежним знаком —
// інакше скасування розділеної оплати «губило» одну з частин при перерахунку.
function reversalRecord(p, note, shiftId) {
  const { cash, card } = paymentSplit(p);
  return {
    id: crypto.randomUUID(),
    clientId: p.clientId,
    date: new Date().toISOString(),
    amount: -p.amount,
    method: p.method,
    cashAmount: p.amount < 0 ? cash : -cash,
    cardAmount: p.amount < 0 ? card : -card,
    item: p.item,
    tariffId: p.tariffId,
    trainerId: p.trainerId,
    sessions: p.sessions,
    note,
    reversalOf: p.id,
    shiftId
  };
}

async function assertNotReversed(t, p) {
  const all = await t.getAll(STORES.payments);
  if (all.some((r) => r.reversalOf === p.id)) throw new Error('Цей запис уже скасовано або відновлено');
  return all;
}

// Запис скасування, списання занять тренера й анулювання абонемента — в одній
// транзакції (db.js: withTransaction): якщо щось не вдалось, не змінюється нічого.
// Перевірка «вже скасовано» — теж усередині, тож подвійне натискання не
// створить двох скасувань.

// p — чинна оплата (початкова або запис відновлення). Повертає запис скасування.
export async function cancelPayment(p, reason) {
  if (!(p.amount > 0)) throw new Error('Скасувати можна лише оплату');
  const shiftId = await currentShiftId(); // до транзакції — див. db.js: withTransaction
  return withTransaction([STORES.payments, STORES.clients, STORES.trainerSessions], async (t) => {
    const all = await assertNotReversed(t, p);
    const client = await t.get(STORES.clients, p.clientId);

    if (p.trainerId && p.sessions) {
      if (!client) throw new Error('Клієнта не знайдено — заняття неможливо списати');
      await debitTrainerPackage(client, p.sessions, p.trainerId, t);
    }

    const record = reversalRecord(p, 'скасування · ' + reason, shiftId);
    if (client && subscriptionBelongsToPayment(client, p, all)) {
      record.revokedSubscription = client.subscription;
      client.subscription = null;
      await t.put(STORES.clients, client);
    }
    await t.put(STORES.payments, record);
    return record;
  });
}

// p — запис скасування. Повертає { record, subscription }, де subscription:
// 'restored' — абонемент повернуто клієнту; 'conflict' — у клієнта вже інший
// абонемент, його не перезаписуємо (адмін вирішує вручну); null — скасування
// абонемент не анулювало, повертати нічого.
export async function restorePayment(p) {
  if (!(p.amount < 0 && p.reversalOf)) throw new Error('Відновити можна лише скасування');
  const shiftId = await currentShiftId(); // до транзакції — див. db.js: withTransaction
  return withTransaction([STORES.payments, STORES.clients, STORES.trainerSessions, STORES.trainers], async (t) => {
    await assertNotReversed(t, p);
    const client = await t.get(STORES.clients, p.clientId);

    if (p.trainerId && p.sessions && client) {
      await creditTrainerPackage(client, p.sessions, p.trainerId, t);
    }

    const record = reversalRecord(p, 'відновлення', shiftId);
    let subscription = null;
    if (p.revokedSubscription && client) {
      if (client.subscription) {
        subscription = 'conflict';
        record.note += ' · абонемент не повернуто: у клієнта вже інший';
      } else {
        // Прив'язка до запису відновлення — його теж можна скасувати знову
        client.subscription = { ...p.revokedSubscription, paymentId: record.id };
        await t.put(STORES.clients, client);
        subscription = 'restored';
      }
    }
    await t.put(STORES.payments, record);
    return { record, subscription };
  });
}
