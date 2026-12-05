// Атомарність операцій з кількома сховищами (db.js: withTransaction):
// збій посередині не має лишати базу в напівзміненому стані.
// Справжній db.js поверх fake-indexeddb.

import 'fake-indexeddb/auto';
import { describe, it, expect } from 'vitest';

const {
  STORES, get, getAll, getAllByIndex, put, getMeta, setMeta,
  withTransaction, importSnapshot, exportSnapshot, renameClientCard, createClientWithCard, deleteClientWithHistory
} = await import('./db.js');
const { checkIn, cancelCheckIn } = await import('./visits.js');
const { sellSubscription } = await import('./subscriptions.js');
const { cancelPayment } = await import('./payments.js');

const MONTH = { id: 't-month', title: 'Місяць', days: 30, visits: 10, price: 800 };

let seq = 0;
const nextId = () => `HC8${String(++seq).padStart(3, '0')}`;
async function newClient(extra = {}) {
  const client = { id: nextId(), type: 'member', name: `Клієнт ${seq}`, subscription: null, ...extra };
  await put(STORES.clients, client);
  return client;
}

describe('withTransaction', () => {
  it('помилка всередині — жоден запис не потрапляє в базу', async () => {
    const id = nextId();
    await expect(withTransaction([STORES.clients, STORES.payments], async (t) => {
      await t.put(STORES.clients, { id, name: 'Має зникнути' });
      await t.put(STORES.payments, { id: 'p-' + id, clientId: id, amount: 1, date: new Date().toISOString() });
      throw new Error('збій посередині');
    })).rejects.toThrow('збій посередині');
    expect(await get(STORES.clients, id)).toBeUndefined();
    expect(await get(STORES.payments, 'p-' + id)).toBeUndefined();
  });

  it('збій самої IndexedDB (запис без ключа) — теж відкат', async () => {
    const id = nextId();
    await expect(withTransaction([STORES.clients], async (t) => {
      await t.put(STORES.clients, { id, name: 'Має зникнути' });
      await t.put(STORES.clients, { name: 'без id' });
    })).rejects.toThrow();
    expect(await get(STORES.clients, id)).toBeUndefined();
  });

  it('успіх — усе записано, повертає результат fn', async () => {
    const id = nextId();
    const res = await withTransaction([STORES.clients, STORES.meta], async (t) => {
      await t.put(STORES.clients, { id, name: 'OK' });
      await t.setMeta('txTest', 42);
      return 'готово';
    });
    expect(res).toBe('готово');
    expect((await get(STORES.clients, id)).name).toBe('OK');
    expect(await getMeta('txTest')).toBe(42);
  });
});

describe('importSnapshot — відновлення з бекапу', () => {
  it('зіпсований файл не стирає поточну базу', async () => {
    const keep = await newClient({ name: 'Поточний клієнт' });
    await setMeta('cardCounter', 77);
    const broken = {
      format: 'herkules-backup',
      clients: [{ id: 'HCX001', name: 'З бекапу' }],
      visits: [], tariffs: [],
      payments: [{ clientId: 'HCX001', amount: 800 }] // без id — запис неможливий
    };
    await expect(importSnapshot(broken)).rejects.toThrow();
    expect((await get(STORES.clients, keep.id)).name).toBe('Поточний клієнт');
    expect(await get(STORES.clients, 'HCX001')).toBeUndefined();
    expect(await getMeta('cardCounter')).toBe(77);
  });

  it('справний файл повністю замінює базу', async () => {
    await newClient();
    const snap = await exportSnapshot();
    const only = { ...snap, clients: [{ id: 'HCY001', name: 'Єдиний', type: 'member', subscription: null }], visits: [], payments: [], cardCounter: 5 };
    await importSnapshot(only);
    expect((await getAll(STORES.clients)).map((c) => c.id)).toEqual(['HCY001']);
    expect(await getMeta('cardCounter')).toBe(5);
  });
});

describe('операції з клієнтом', () => {
  it('renameClientCard: переносить історію і зміни форми однією транзакцією', async () => {
    const c = await newClient({ name: 'Старе імʼя' });
    await sellSubscription(c, MONTH, { startDate: '2026-12-01', method: 'cash' });
    await checkIn(await get(STORES.clients, c.id));
    const newId = nextId();
    const fresh = await get(STORES.clients, c.id);
    await renameClientCard(c.id, newId, { ...fresh, name: 'Нове імʼя' });

    expect(await get(STORES.clients, c.id)).toBeUndefined();
    const moved = await get(STORES.clients, newId);
    expect(moved.name).toBe('Нове імʼя');
    expect(moved.subscription.visitsLeft).toBe(9);
    expect(await getAllByIndex(STORES.payments, 'clientId', newId)).toHaveLength(1);
    expect(await getAllByIndex(STORES.visits, 'clientId', newId)).toHaveLength(1);
    expect(await getAllByIndex(STORES.payments, 'clientId', c.id)).toHaveLength(0);
  });

  it('renameClientCard на зайнятий номер — нічого не змінюється', async () => {
    const a = await newClient();
    const b = await newClient();
    await expect(renameClientCard(a.id, b.id)).rejects.toThrow(/вже зайнята/);
    expect(await get(STORES.clients, a.id)).toBeTruthy();
  });

  it('createClientWithCard: картка HC#### піднімає лічильник; зайнята — помилка', async () => {
    await setMeta('cardCounter', 3);
    await createClientWithCard({ id: 'HC0042', name: 'Зі стійки' }, 'HC');
    expect(await getMeta('cardCounter')).toBe(42);
    await createClientWithCard({ id: 'XYZ-1', name: 'Чужий формат' }, 'HC');
    expect(await getMeta('cardCounter')).toBe(42);
    await expect(createClientWithCard({ id: 'HC0042', name: 'Дубль' }, 'HC')).rejects.toThrow(/вже зайнята/);
    expect((await get(STORES.clients, 'HC0042')).name).toBe('Зі стійки');
  });

  it('deleteClientWithHistory: клієнт, візити й оплати — разом', async () => {
    const c = await newClient();
    await sellSubscription(c, MONTH, { startDate: '2026-12-01', method: 'cash' });
    await checkIn(await get(STORES.clients, c.id));
    await deleteClientWithHistory(c.id);
    expect(await get(STORES.clients, c.id)).toBeUndefined();
    expect(await getAllByIndex(STORES.visits, 'clientId', c.id)).toHaveLength(0);
    expect(await getAllByIndex(STORES.payments, 'clientId', c.id)).toHaveLength(0);
  });
});

describe('візити й оплати', () => {
  it('вхід списує візит, скасування входу повертає і пише журнал адміністратора', async () => {
    const c = await newClient();
    await sellSubscription(c, MONTH, { startDate: '2026-12-01', method: 'cash' });
    const client = await get(STORES.clients, c.id);
    const visit = await checkIn(client);
    expect(client.subscription.visitsLeft).toBe(9); // об'єкт на екрані оновлено
    expect((await get(STORES.clients, c.id)).subscription.visitsLeft).toBe(9);

    await cancelCheckIn(visit, { adminOverride: true });
    expect(await get(STORES.visits, visit.id)).toBeUndefined();
    expect((await get(STORES.clients, c.id)).subscription.visitsLeft).toBe(10);
    const log = await getMeta('adminLog', []);
    expect(log.at(-1)).toMatchObject({ action: 'cancel-visit', details: { visitId: visit.id } });
  });

  it('подвійне натискання «Скасувати оплату» — лише одне скасування', async () => {
    const c = await newClient();
    const pay = await sellSubscription(c, MONTH, { startDate: '2026-12-01', method: 'cash' });
    const results = await Promise.allSettled([cancelPayment(pay, 'помилка'), cancelPayment(pay, 'помилка')]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((r) => r.status === 'rejected').reason.message).toMatch(/уже скасовано/);
    const reversals = (await getAll(STORES.payments)).filter((p) => p.reversalOf === pay.id);
    expect(reversals).toHaveLength(1);
  });
});
