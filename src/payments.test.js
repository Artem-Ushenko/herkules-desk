// Регресійні тести скасування/відновлення оплат (payments.js) і того, як
// скасовані оплати рахуються у звіті зміни (shifts.js: summarize):
// - скасування оплати абонемента анулює абонемент, куплений саме нею;
//   відновлення — повертає;
// - ланцюжок оплата → скасування → відновлення → скасування… будь-якої
//   довжини рахується правильно (раніше третій крок «воскрешав» оплату у звіті).

import { describe, it, expect, vi } from 'vitest';

vi.mock('./db.js', () => {
  const stores = {};
  const ensure = (name) => (stores[name] ??= new Map());
  const STORES = {
    clients: 'clients', visits: 'visits', payments: 'payments', tariffs: 'tariffs',
    shifts: 'shifts', meta: 'meta', trainers: 'trainers', trainerSessions: 'trainerSessions'
  };
  return {
    STORES,
    CANCEL_REASONS: ['помилка', 'повернення', 'виправлення'],
    get: async (store, id) => ensure(store).get(id) ?? null,
    getAll: async (store) => Array.from(ensure(store).values()),
    getAllByIndex: async (store, indexName, value) =>
      Array.from(ensure(store).values()).filter((r) => r[indexName] === value),
    put: async (store, record) => { ensure(store).set(record.id ?? record.key, record); return record; },
    remove: async (store, id) => { ensure(store).delete(id); },
    clear: async (store) => { ensure(store).clear(); },
    getMeta: async (key, fallback = null) => (ensure('meta').has(key) ? ensure('meta').get(key).value : fallback),
    setMeta: async (key, value) => { ensure('meta').set(key, { key, value }); }
  };
});

const { STORES, get, getAll, put, clear } = await import('./db.js');
const { sellSubscription, addTrainer, sellTrainerPackage } = await import('./subscriptions.js');
const { cancelPayment, restorePayment, subscriptionBelongsToPayment, changePaymentMethod } = await import('./payments.js');
const { openShift, closeCurrentShift, summarize, getCurrentShift, expectedCashFor } = await import('./shifts.js');
const { cancelledPaymentIds } = await import('./utils.js');

const MONTH = { id: 't-month', title: 'Місяць', days: 30, visits: null, price: 800 };
const QUARTER = { id: 't-quarter', title: 'Квартал', days: 90, visits: null, price: 2000 };

let seq = 0;
async function newClient() {
  const client = { id: `HC9${String(++seq).padStart(3, '0')}`, type: 'member', name: `Клієнт ${seq}`, subscription: null };
  await put(STORES.clients, client);
  return client;
}

const reload = (id) => get(STORES.clients, id);

// Запис, який зараз «на кінці» ланцюжка компенсацій для оплати p
async function chainTail(p) {
  const all = await getAll(STORES.payments);
  let cur = p;
  for (let r = all.find((x) => x.reversalOf === cur.id); r; r = all.find((x) => x.reversalOf === cur.id)) cur = r;
  return cur;
}

describe('cancelledPaymentIds — ланцюжок довільної довжини', () => {
  const P = { id: 'P', amount: 800 };
  const C1 = { id: 'C1', amount: -800, reversalOf: 'P' };
  const R1 = { id: 'R1', amount: 800, reversalOf: 'C1' };
  const C2 = { id: 'C2', amount: -800, reversalOf: 'R1' };
  const R2 = { id: 'R2', amount: 800, reversalOf: 'C2' };

  it('без компенсацій — чинна', () => {
    expect(cancelledPaymentIds([P]).has('P')).toBe(false);
  });
  it('скасована', () => {
    expect(cancelledPaymentIds([P, C1]).has('P')).toBe(true);
  });
  it('скасована й відновлена — чинна', () => {
    expect(cancelledPaymentIds([P, C1, R1]).has('P')).toBe(false);
  });
  it('скасування відновлення — знову скасована (регресія: раніше рахувалась чинною)', () => {
    expect(cancelledPaymentIds([P, C1, R1, C2]).has('P')).toBe(true);
  });
  it('відновлена вдруге — чинна; порядок записів не важливий', () => {
    expect(cancelledPaymentIds([R2, C2, P, R1, C1]).has('P')).toBe(false);
  });
  it('повертає лише початкові оплати, не компенсуючі записи', () => {
    expect([...cancelledPaymentIds([P, C1, R1, C2])]).toEqual(['P']);
  });
});

describe('скасування оплати абонемента анулює абонемент', () => {
  it('скасування → абонемент знято, знімок у записі скасування', async () => {
    const client = await newClient();
    const pay = await sellSubscription(client, MONTH, { startDate: '2026-12-01', method: 'cash' });
    expect((await reload(client.id)).subscription.paymentId).toBe(pay.id);

    const rec = await cancelPayment(pay, 'повернення');
    expect((await reload(client.id)).subscription).toBeNull();
    expect(rec.revokedSubscription.title).toBe('Місяць');
    expect(rec.amount).toBe(-800);
    expect(rec.reversalOf).toBe(pay.id);
  });

  it('відновлення повертає абонемент у тому ж стані, і його можна скасувати знову', async () => {
    const client = await newClient();
    const pay = await sellSubscription(client, MONTH, { startDate: '2026-12-01', method: 'card' });
    const cancel = await cancelPayment(pay, 'помилка');

    const { record: restore, subscription } = await restorePayment(cancel);
    expect(subscription).toBe('restored');
    const restored = (await reload(client.id)).subscription;
    expect(restored.endDate).toBe('2026-12-30');
    expect(restored.paymentId).toBe(restore.id);

    await cancelPayment(restore, 'помилка');
    expect((await reload(client.id)).subscription).toBeNull();
  });

  it('скасування старої оплати не чіпає новіший абонемент', async () => {
    const client = await newClient();
    const oldPay = await sellSubscription(client, MONTH, { startDate: '2026-11-01', method: 'cash' });
    await sellSubscription(await reload(client.id), QUARTER, { startDate: '2026-12-01', method: 'cash' });

    const rec = await cancelPayment(oldPay, 'виправлення');
    expect(rec.revokedSubscription).toBeUndefined();
    expect((await reload(client.id)).subscription.title).toBe('Квартал');
  });

  it('відновлення не перезаписує інший абонемент, куплений після скасування', async () => {
    const client = await newClient();
    const pay = await sellSubscription(client, MONTH, { startDate: '2026-12-01', method: 'cash' });
    const cancel = await cancelPayment(pay, 'виправлення');
    await sellSubscription(await reload(client.id), QUARTER, { startDate: '2026-12-01', method: 'cash' });

    const { record, subscription } = await restorePayment(cancel);
    expect(subscription).toBe('conflict');
    expect(record.note).toMatch(/абонемент не повернуто/);
    expect((await reload(client.id)).subscription.title).toBe('Квартал');
  });

  it('старий абонемент без paymentId: анулюється лише найновішою оплатою того ж тарифу', async () => {
    const client = await newClient();
    const older = await sellSubscription(client, MONTH, { startDate: '2026-10-01', method: 'cash' });
    older.date = '2026-10-01T10:00:00.000Z';
    await put(STORES.payments, older);
    const newer = await sellSubscription(await reload(client.id), MONTH, { startDate: '2026-11-01', method: 'cash' });
    const c = await reload(client.id);
    delete c.subscription.paymentId; // як у абонементів, проданих до цього виправлення
    await put(STORES.clients, c);

    const all = await getAll(STORES.payments);
    expect(subscriptionBelongsToPayment(c, older, all)).toBe(false);
    expect(subscriptionBelongsToPayment(c, newer, all)).toBe(true);

    await cancelPayment(older, 'помилка');
    expect((await reload(client.id)).subscription).not.toBeNull();
    await cancelPayment(newer, 'помилка');
    expect((await reload(client.id)).subscription).toBeNull();
  });

  it('повторне скасування того самого запису заборонене', async () => {
    const client = await newClient();
    const pay = await sellSubscription(client, MONTH, { startDate: '2026-12-01', method: 'cash' });
    const cancel = await cancelPayment(pay, 'помилка');
    await expect(cancelPayment(pay, 'помилка')).rejects.toThrow(/уже скасовано/);
    await restorePayment(cancel);
    await expect(restorePayment(cancel)).rejects.toThrow(/уже скасовано/);
  });

  it('скасування пакета тренера й далі списує заняття і не чіпає абонемент', async () => {
    const client = await newClient();
    await sellSubscription(client, MONTH, { startDate: '2026-12-01', method: 'cash' });
    const trainer = await addTrainer('Тренер Тест');
    const pay = await sellTrainerPackage(await reload(client.id), { sessions: 4, pricePerSession: 400, trainerId: trainer.id, method: 'cash' });

    await cancelPayment(pay, 'помилка');
    const c = await reload(client.id);
    expect(c.trainerPackage.sessionsLeft).toBe(0);
    expect(c.subscription.title).toBe('Місяць');
  });
});

describe('звіт зміни: ланцюжок скасувань', () => {
  it('оплата → скасування → відновлення → скасування не рахується у звіті й готівці', async () => {
    await clear(STORES.payments);
    if (await getCurrentShift()) await closeCurrentShift();
    const { shift } = await openShift('Оксана', 500);

    const client = await newClient();
    const pay = await sellSubscription(client, MONTH, { startDate: '2026-12-01', method: 'cash' });
    const fresh = await summarize(shift);
    expect(fresh.cashTotal).toBe(800);
    expect(fresh.subscriptionSaleCount).toBe(1);

    const c1 = await cancelPayment(pay, 'помилка');
    expect((await summarize(shift)).cashTotal).toBe(0);

    const { record: r1 } = await restorePayment(c1);
    expect((await summarize(shift)).cashTotal).toBe(800);

    await cancelPayment(await chainTail(pay), 'помилка');
    expect(r1.reversalOf).toBe(c1.id);
    const after = await summarize(shift);
    expect(after.cashTotal).toBe(0);
    expect(after.paymentCount).toBe(0);
    expect(after.subscriptionSaleCount).toBe(0);

    const closed = await closeCurrentShift('staff', 500);
    expect(closed.expectedCash).toBe(500);
  });

  it('тренування за зміну по тренерах, без скасованих оплат', async () => {
    await clear(STORES.payments);
    if (await getCurrentShift()) await closeCurrentShift();
    const { shift } = await openShift('Оксана', 0);

    const zoriana = await addTrainer('Зоряна');
    const marharyta = await addTrainer('Маргарита');
    const a = await newClient();
    const b = await newClient();
    await sellTrainerPackage(a, { sessions: 1, pricePerSession: 400, trainerId: zoriana.id, method: 'cash' });
    await sellTrainerPackage(b, { sessions: 2, pricePerSession: 400, trainerId: marharyta.id, method: 'card' });
    const cancelled = await sellTrainerPackage(await reload(a.id), { sessions: 3, pricePerSession: 400, trainerId: zoriana.id, method: 'cash' });
    await cancelPayment(cancelled, 'помилка');

    const stats = await summarize(shift);
    expect(stats.trainerSessions).toEqual([
      { name: 'Зоряна', sessions: 1 },
      { name: 'Маргарита', sessions: 2 }
    ]);
    const closed = await closeCurrentShift('staff', 400);
    expect(closed.trainerSessions).toHaveLength(2);
  });
});

describe('звіт зміни: виправлення оплат з минулих змін', () => {
  async function freshShift(opening) {
    if (await getCurrentShift()) await closeCurrentShift();
    return (await openShift('Оксана', opening)).shift;
  }

  it('скасування вчорашньої оплати зменшує «має бути в касі» сьогодні', async () => {
    await clear(STORES.payments);
    const yesterday = await freshShift(0);
    const client = await newClient();
    const pay = await sellSubscription(client, MONTH, { startDate: '2026-12-01', method: 'cash' });
    const closedYesterday = await closeCurrentShift('staff', 800);
    expect(closedYesterday.cashTotal).toBe(800);
    expect(closedYesterday.correctionCount).toBe(0);

    const today = await freshShift(1000);
    expect(yesterday.id).not.toBe(today.id);
    await cancelPayment(pay, 'повернення');
    const stats = await summarize(today);
    expect(stats.cashTotal).toBe(0); // продажі сьогоднішньої зміни
    expect(stats.paymentCount).toBe(0);
    expect(stats.correctionCount).toBe(1);
    expect(stats.correctionCash).toBe(-800);
    expect(stats.correctionTotal).toBe(-800);
    expect(expectedCashFor(today, stats)).toBe(200);

    const closed = await closeCurrentShift('staff', 200);
    expect(closed.expectedCash).toBe(200);
    expect(closed.correctionCash).toBe(-800);
  });

  it('розділена оплата: повертаються обидві частини окремо', async () => {
    await clear(STORES.payments);
    await freshShift(0);
    const pay = await sellSubscription(await newClient(), MONTH, { startDate: '2026-12-01', cashAmount: 300, cardAmount: 500 });
    await closeCurrentShift();

    const today = await freshShift(500);
    await cancelPayment(pay, 'повернення');
    const stats = await summarize(today);
    expect(stats.correctionCash).toBe(-300);
    expect(stats.correctionCard).toBe(-500);
    expect(expectedCashFor(today, stats)).toBe(200);
  });

  it('скасування й відновлення вчорашньої оплати в одну зміну — разом нуль', async () => {
    await clear(STORES.payments);
    await freshShift(0);
    const pay = await sellSubscription(await newClient(), MONTH, { startDate: '2026-12-01', method: 'cash' });
    await closeCurrentShift();

    const today = await freshShift(500);
    const cancel = await cancelPayment(pay, 'помилка');
    await restorePayment(cancel);
    const stats = await summarize(today);
    expect(stats.correctionCount).toBe(2);
    expect(stats.correctionCash).toBe(0);
    expect(expectedCashFor(today, stats)).toBe(500);
  });

  it('скасування в ту ж зміну — не виправлення, а просто не рахується', async () => {
    await clear(STORES.payments);
    const shift = await freshShift(500);
    const pay = await sellSubscription(await newClient(), MONTH, { startDate: '2026-12-01', method: 'cash' });
    await cancelPayment(pay, 'помилка');
    const stats = await summarize(shift);
    expect(stats.cashTotal).toBe(0);
    expect(stats.correctionCount).toBe(0);
    expect(expectedCashFor(shift, stats)).toBe(500);
  });

  it('оплату скасували в ту ж зміну, а відновили наступного дня — гроші приходять у нову зміну', async () => {
    await clear(STORES.payments);
    await freshShift(0);
    const pay = await sellSubscription(await newClient(), MONTH, { startDate: '2026-12-01', method: 'cash' });
    const cancel = await cancelPayment(pay, 'помилка');
    const closed = await closeCurrentShift();
    expect(closed.cashTotal).toBe(0);

    const today = await freshShift(0);
    await restorePayment(cancel);
    const stats = await summarize(today);
    expect(stats.correctionCash).toBe(800);
    expect(expectedCashFor(today, stats)).toBe(800);
  });
});

describe('зміна способу оплати в закритій зміні перераховує зміну', () => {
  const later = (ms) => new Promise((r) => setTimeout(r, ms));
  async function freshShift(opening) {
    if (await getCurrentShift()) await closeCurrentShift();
    return (await openShift('Оксана', opening)).shift;
  }

  it('касир натиснув «готівка» замість «картка»: після виправлення каса зійшлася', async () => {
    await clear(STORES.payments);
    const shift = await freshShift(500);
    const pay = await sellSubscription(await newClient(), MONTH, { startDate: '2026-12-01', method: 'cash' });
    const closed = await closeCurrentShift('staff', 500); // у касі лише розмінна — клієнт платив карткою
    expect(closed.expectedCash).toBe(1300);

    const { payment, shift: fixed } = await changePaymentMethod(pay, 0, 800);
    expect(payment.method).toBe('card');
    expect(fixed.id).toBe(shift.id);
    expect(fixed.cashTotal).toBe(0);
    expect(fixed.cardTotal).toBe(800);
    expect(fixed.expectedCash).toBe(500);
    expect(fixed.countedCash).toBe(500);
    expect(fixed.editedAt).toBeTypeOf('number');
    expect((await get(STORES.shifts, shift.id)).expectedCash).toBe(500);
  });

  it('оплата відкритої зміни — зміна не перераховується (порахується при закритті)', async () => {
    await clear(STORES.payments);
    await freshShift(0);
    const pay = await sellSubscription(await newClient(), MONTH, { startDate: '2026-12-01', method: 'cash' });
    const { shift } = await changePaymentMethod(pay, 300, 500);
    expect(shift).toBeNull();
    const closed = await closeCurrentShift('staff', 300);
    expect(closed.cashTotal).toBe(300);
    expect(closed.cardTotal).toBe(500);
  });

  it('перерахунок на момент закриття: пізніше скасування не переноситься назад', async () => {
    await clear(STORES.payments);
    const yesterday = await freshShift(0);
    const pay = await sellSubscription(await newClient(), MONTH, { startDate: '2026-12-01', method: 'cash' });
    await closeCurrentShift('staff', 800);
    await later(5);
    await freshShift(1000);
    await cancelPayment(pay, 'повернення'); // уже враховано як виправлення сьогодні

    const { shift: fixed } = await changePaymentMethod(pay, 0, 800);
    expect(fixed.id).toBe(yesterday.id);
    expect(fixed.cashTotal).toBe(0);
    expect(fixed.cardTotal).toBe(800); // учора оплата ще діяла
    expect(fixed.paymentCount).toBe(1);
  });

  it('суми не змінились — нічого не перераховується', async () => {
    await clear(STORES.payments);
    await freshShift(0);
    const pay = await sellSubscription(await newClient(), MONTH, { startDate: '2026-12-01', method: 'cash' });
    await closeCurrentShift();
    const { shift } = await changePaymentMethod(pay, 800, 0);
    expect(shift).toBeNull();
  });

  it('сума готівки й картки має дорівнювати сумі оплати', async () => {
    const pay = await sellSubscription(await newClient(), MONTH, { startDate: '2026-12-01', method: 'cash' });
    await expect(changePaymentMethod(pay, 100, 100)).rejects.toThrow(/дорівнювати 800/);
  });
});

