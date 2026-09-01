// Регресійні тести для алгоритму скасування пакета тренувань:
// - оплату можна скасувати (debitTrainerPackage) лише поки куплені нею
//   заняття ще непроведені (сидять у sessionsLeft клієнта);
// - якщо частина вже проведена (відмічена), спершу тренер має сам
//   скасувати їх проведення (cancelTrainerSessions) — це повертає заняття
//   в залишок клієнта і прибирає їх зі статистики зарплати
//   (getTrainerMonthlyStats), і лише тоді оплату можна скасувати.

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
  addTrainer, sellTrainerPackage, markTrainerSessionUsed, getTrainerMonthlyStats,
  cancelTrainerSessions, debitTrainerPackage, creditTrainerPackage
} = await import('./subscriptions.js');

describe('пакет тренувань: скасування оплати заблоковане, поки заняття проведені', () => {
  it('debitTrainerPackage відмовляє, доки тренер не скасує проведені заняття, і працює після', async () => {
    const trainer = await addTrainer('Тренер А');
    const client = { id: 'c1', type: 'member', name: 'Клієнт' };
    await put(STORES.clients, client);

    const payment = await sellTrainerPackage(client, {
      sessions: 3, pricePerSession: 400, trainerId: trainer.id, method: 'cash'
    });
    expect(client.trainerPackage.sessionsLeft).toBe(3);

    await markTrainerSessionUsed(client);
    await markTrainerSessionUsed(client);
    expect(client.trainerPackage.sessionsLeft).toBe(1);

    const monthISO = new Date().toISOString().slice(0, 7);
    let stats = await getTrainerMonthlyStats(monthISO);
    expect(stats.find((t) => t.id === trainer.id).count).toBe(2);

    // Оплату скасувати не можна: на рахунку лише 1 непроведене заняття з 3 куплених
    await expect(debitTrainerPackage(client, payment.sessions)).rejects.toThrow();

    // Тренер каже скасувати проведення обох занять
    const cancelled = await cancelTrainerSessions(client, 2);
    expect(cancelled).toBe(2);
    expect(client.trainerPackage.sessionsLeft).toBe(3);

    stats = await getTrainerMonthlyStats(monthISO);
    expect(stats.find((t) => t.id === trainer.id).count).toBe(0);

    // Тепер оплату скасувати можна — весь пакет іде на нуль
    await debitTrainerPackage(client, payment.sessions);
    expect(client.trainerPackage.sessionsTotal).toBe(0);
    expect(client.trainerPackage.sessionsLeft).toBe(0);

    // Відновлення оплати повертає куплені заняття назад
    await creditTrainerPackage(client, payment.sessions);
    expect(client.trainerPackage.sessionsTotal).toBe(3);
    expect(client.trainerPackage.sessionsLeft).toBe(3);
  });

  it('debitTrainerPackage дозволяє скасувати оплату одразу, якщо жодне заняття ще не проведено', async () => {
    const trainer = await addTrainer('Тренер Б');
    const client = { id: 'c2', type: 'member', name: 'Клієнт 2' };
    await put(STORES.clients, client);

    const payment = await sellTrainerPackage(client, {
      sessions: 5, pricePerSession: 400, trainerId: trainer.id, method: 'cash'
    });
    await debitTrainerPackage(client, payment.sessions);
    expect(client.trainerPackage.sessionsTotal).toBe(0);
    expect(client.trainerPackage.sessionsLeft).toBe(0);
  });

  it('cancelTrainerSessions не дозволяє скасувати більше, ніж фактично проведено', async () => {
    const trainer = await addTrainer('Тренер В');
    const client = { id: 'c3', type: 'member', name: 'Клієнт 3' };
    await put(STORES.clients, client);

    await sellTrainerPackage(client, { sessions: 2, pricePerSession: 400, trainerId: trainer.id, method: 'cash' });
    await markTrainerSessionUsed(client);

    await expect(cancelTrainerSessions(client, 2)).rejects.toThrow();
  });
});
