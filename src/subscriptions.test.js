// Регресійні тести для пакета персональних тренувань: заняття зараховуються
// тренеру ОДРАЗУ при продажу (без окремого підтвердження проведення), і
// можуть бути скасовані двома шляхами:
// - cancelTrainerSessions (картка клієнта/тренера) — скасовує N найновіших
//   зарахованих занять клієнта з конкретним тренером, знімає їх зі
//   статистики зарплати (getTrainerMonthlyStats) і зменшує sessionsTotal/
//   sessionsLeft клієнта;
// - debitTrainerPackage (SalesScreen: cancelPayment) — скасування самої
//   оплати, дозволене лише поки на рахунку клієнта досить нескасованих
//   занять, щоб її покрити (sessionsLeft >= payment.sessions).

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
    getMeta: async (key, fallback = null) => (ensure('meta').has(key) ? ensure('meta').get(key).value : fallback),
    setMeta: async (key, value) => { ensure('meta').set(key, { key, value }); }
  };
});

const { STORES, put } = await import('./db.js');
const {
  addTrainer, sellTrainerPackage, getTrainerMonthlyStats, getTrainerClientBreakdown,
  cancelTrainerSessions, debitTrainerPackage, creditTrainerPackage
} = await import('./subscriptions.js');

const monthISO = new Date().toISOString().slice(0, 7);

describe('пакет тренувань: автоматичне зарахування тренеру при продажу', () => {
  it('sellTrainerPackage одразу зараховує всі куплені заняття в статистику тренера', async () => {
    const trainer = await addTrainer('Тренер А');
    const client = { id: 'c1', type: 'member', name: 'Клієнт' };
    await put(STORES.clients, client);

    await sellTrainerPackage(client, { sessions: 3, pricePerSession: 400, trainerId: trainer.id, method: 'cash' });
    expect(client.trainerPackage.sessionsTotal).toBe(3);
    expect(client.trainerPackage.sessionsLeft).toBe(3);

    const stats = await getTrainerMonthlyStats(monthISO);
    expect(stats.find((t) => t.id === trainer.id).count).toBe(3);

    const breakdown = await getTrainerClientBreakdown(trainer.id);
    expect(breakdown).toEqual([{ clientId: 'c1', clientName: 'Клієнт', count: 3, lastDate: expect.any(String) }]);
  });

  it('cancelTrainerSessions скасовує N зарахованих занять і знімає їх зі статистики', async () => {
    const trainer = await addTrainer('Тренер Б');
    const client = { id: 'c2', type: 'member', name: 'Клієнт 2' };
    await put(STORES.clients, client);

    await sellTrainerPackage(client, { sessions: 5, pricePerSession: 400, trainerId: trainer.id, method: 'cash' });

    const cancelled = await cancelTrainerSessions(client, 2, trainer.id);
    expect(cancelled).toBe(2);
    expect(client.trainerPackage.sessionsTotal).toBe(3);
    expect(client.trainerPackage.sessionsLeft).toBe(3);

    const stats = await getTrainerMonthlyStats(monthISO);
    expect(stats.find((t) => t.id === trainer.id).count).toBe(3);
  });

  it('cancelTrainerSessions відмовляє скасувати більше, ніж зараховано клієнту', async () => {
    const trainer = await addTrainer('Тренер В');
    const client = { id: 'c3', type: 'member', name: 'Клієнт 3' };
    await put(STORES.clients, client);

    await sellTrainerPackage(client, { sessions: 2, pricePerSession: 400, trainerId: trainer.id, method: 'cash' });
    await expect(cancelTrainerSessions(client, 3, trainer.id)).rejects.toThrow();
  });

  it('debitTrainerPackage (скасування оплати) відмовляє, якщо частину вже скасовано, і працює після повного скасування', async () => {
    const trainer = await addTrainer('Тренер Г');
    const client = { id: 'c4', type: 'member', name: 'Клієнт 4' };
    await put(STORES.clients, client);

    const payment = await sellTrainerPackage(client, { sessions: 3, pricePerSession: 400, trainerId: trainer.id, method: 'cash' });

    // Тренер скасовує 2 з 3 (напр. картка тренера) — на рахунку лишається 1,
    // а платіж покривав 3: скасувати платіж не можна.
    await cancelTrainerSessions(client, 2, trainer.id);
    await expect(debitTrainerPackage(client, payment.sessions, trainer.id)).rejects.toThrow();

    // Клієнт купує ще 2 (пул поповнюється до 3) — тепер платіж можна скасувати.
    await sellTrainerPackage(client, { sessions: 2, pricePerSession: 400, trainerId: trainer.id, method: 'cash' });
    expect(client.trainerPackage.sessionsLeft).toBe(3);

    await debitTrainerPackage(client, payment.sessions, trainer.id);
    expect(client.trainerPackage.sessionsTotal).toBe(0);
    expect(client.trainerPackage.sessionsLeft).toBe(0);

    const stats = await getTrainerMonthlyStats(monthISO);
    expect(stats.find((t) => t.id === trainer.id).count).toBe(0);
  });

  it('creditTrainerPackage (відновлення оплати) повертає заняття й знову зараховує тренеру', async () => {
    const trainer = await addTrainer('Тренер Ґ');
    const client = { id: 'c5', type: 'member', name: 'Клієнт 5' };
    await put(STORES.clients, client);

    const payment = await sellTrainerPackage(client, { sessions: 4, pricePerSession: 400, trainerId: trainer.id, method: 'cash' });
    await debitTrainerPackage(client, payment.sessions, trainer.id);
    expect(client.trainerPackage.sessionsTotal).toBe(0);

    await creditTrainerPackage(client, payment.sessions, trainer.id);
    expect(client.trainerPackage.sessionsTotal).toBe(4);
    expect(client.trainerPackage.sessionsLeft).toBe(4);

    const stats = await getTrainerMonthlyStats(monthISO);
    expect(stats.find((t) => t.id === trainer.id).count).toBe(4);
  });

  it('debitTrainerPackage не блокує скасування старого пакета без логу занять (best-effort void)', async () => {
    const trainer = await addTrainer('Тренер Д');
    const client = {
      id: 'c6', type: 'member', name: 'Клієнт 6',
      trainerPackage: { sessionsTotal: 2, sessionsLeft: 2, pricePerSession: 400, trainerId: trainer.id, trainerName: trainer.name, purchasedAt: new Date().toISOString() }
    };
    await put(STORES.clients, client);

    await debitTrainerPackage(client, 2, trainer.id);
    expect(client.trainerPackage.sessionsTotal).toBe(0);
    expect(client.trainerPackage.sessionsLeft).toBe(0);
  });
});
