// Атомарність операцій з кількома сховищами (db.js: withTransaction):
// збій посередині не має лишати базу в напівзміненому стані.
// Справжній db.js поверх fake-indexeddb.

import 'fake-indexeddb/auto';
import { describe, it, expect } from 'vitest';

const {
  STORES, get, getAll, getAllByIndex, put, getMeta, setMeta,
  withTransaction, importSnapshot, exportSnapshot, renameClientCard, createClientWithCard, deleteClientAnonymized, updateClient,
  isDeletedClientId, DELETED_CLIENT_NAME
} = await import('./db.js');
const { checkIn, cancelCheckIn } = await import('./visits.js');
const {
  sellSubscription, freezeSubscription, unfreezeSubscription, editSubscription,
  addTrainer, sellTrainerPackage, cancelTrainerSessions, editTrainerPackage, getTrainerClientBreakdown
} = await import('./subscriptions.js');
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

describe('бекап: службові записи', () => {
  it('ціна заняття з тренером і журнал адміністратора — у бекапі й відновлюються', async () => {
    await setMeta('trainerPrice', 550);
    await setMeta('adminLog', [{ at: '2026-12-01T10:00:00.000Z', action: 'cancel-visit', details: { visitId: 'v1' } }]);
    await setMeta('cloudReport', { url: 'https://script.example/exec', token: 'СЕКРЕТ' });
    const snap = JSON.parse(JSON.stringify(await exportSnapshot())); // як у файлі
    expect(snap.trainerPrice).toBe(550);
    expect(snap.adminLog).toHaveLength(1);
    expect(JSON.stringify(snap)).not.toContain('СЕКРЕТ');

    await setMeta('trainerPrice', 300);
    await setMeta('adminLog', []);
    await importSnapshot(snap);
    expect(await getMeta('trainerPrice')).toBe(550);
    expect((await getMeta('adminLog'))[0].action).toBe('cancel-visit');
    // секрет Telegram на цьому ПК не зачеплено
    expect((await getMeta('cloudReport')).token).toBe('СЕКРЕТ');
  });

  it('старий бекап без цих полів не скидає поточну ціну й журнал', async () => {
    await setMeta('trainerPrice', 450);
    await setMeta('adminLog', [{ at: 'x', action: 'reopen-visit', details: {} }]);
    const snap = await exportSnapshot();
    delete snap.trainerPrice;
    delete snap.adminLog;
    await importSnapshot(snap);
    expect(await getMeta('trainerPrice')).toBe(450);
    expect(await getMeta('adminLog')).toHaveLength(1);
  });

  it('ціну не змінювали — у бекапі null, при відновленні нічого не перезаписується', async () => {
    const { remove } = await import('./db.js');
    await remove(STORES.meta, 'trainerPrice');
    const snap = await exportSnapshot();
    expect(snap.trainerPrice).toBeNull();
    await setMeta('trainerPrice', 500);
    await importSnapshot(snap);
    expect(await getMeta('trainerPrice')).toBe(500);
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

  it('deleteClientAnonymized: особисті дані стерто, гроші й заняття лишились знеособленими', async () => {
    const c = await newClient({ name: 'Іван Секретний', phone: '0671112233', medicalNotes: 'астма' });
    const subPay = await sellSubscription(c, MONTH, { startDate: '2026-12-01', method: 'cash' });
    const trainer = await addTrainer('Зоряна');
    const pkgPay = await sellTrainerPackage(await get(STORES.clients, c.id), { sessions: 3, pricePerSession: 400, trainerId: trainer.id, method: 'card' });
    const visit = await checkIn(await get(STORES.clients, c.id));
    await cancelCheckIn(visit, { adminOverride: true }); // запис у журнал адміністратора з номером картки
    await checkIn(await get(STORES.clients, c.id));

    const anonId = await deleteClientAnonymized(c.id);
    expect(anonId).toMatch(/^DEL-/);
    expect(isDeletedClientId(anonId)).toBe(true);
    expect(await get(STORES.clients, c.id)).toBeUndefined();

    // Жодного сліду номера картки чи імені в історії
    const everything = JSON.stringify({
      visits: await getAll(STORES.visits),
      payments: await getAll(STORES.payments),
      sessions: await getAll(STORES.trainerSessions),
      adminLog: await getMeta('adminLog', [])
    });
    expect(everything).not.toContain(c.id);
    expect(everything).not.toContain('Іван Секретний');
    expect(everything).not.toContain('0671112233');

    // Гроші й заняття на місці
    const payments = await getAllByIndex(STORES.payments, 'clientId', anonId);
    expect(payments.map((p) => p.id).sort()).toEqual([subPay.id, pkgPay.id].sort());
    expect(payments.reduce((s, p) => s + p.amount, 0)).toBe(2000);
    expect(await getAllByIndex(STORES.visits, 'clientId', anonId)).toHaveLength(1);
    const breakdown = await getTrainerClientBreakdown(trainer.id);
    expect(breakdown).toEqual([expect.objectContaining({ clientId: anonId, clientName: DELETED_CLIENT_NAME, count: 3 })]);
    expect((await getAll(STORES.trainerSessions)).filter((l) => l.trainerId === trainer.id && !l.cancelledAt)).toHaveLength(3);

    // Звільнений номер картки — новий клієнт без чужої історії
    await createClientWithCard({ id: c.id, type: 'member', name: 'Новий', subscription: null }, 'HC');
    expect(await getAllByIndex(STORES.payments, 'clientId', c.id)).toHaveLength(0);
  });

  it('deleteClientAnonymized: неіснуючий клієнт — помилка, нічого не змінено', async () => {
    await expect(deleteClientAnonymized('HC-нема')).rejects.toThrow(/не знайдено/);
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

// Пункт 6 аналізу: картку клієнта відкрито на екрані давно, а тим часом
// клієнта відсканували на стійці чи продали йому заняття. Дія з картки не
// має повертати старі значення (запис цілого застарілого об'єкта).
describe('застарілий об\'єкт клієнта з екрана', () => {
  async function memberWithSub() {
    const c = await newClient();
    await sellSubscription(c, MONTH, { startDate: '2026-12-01', method: 'cash' });
    return c.id;
  }
  const load = (id) => get(STORES.clients, id);

  it('заморозка зі старої картки не повертає списаний на стійці візит', async () => {
    const id = await memberWithSub();
    const staleCard = await load(id); // картку відкрито
    await checkIn(await load(id)); // скан на стійці: 10 → 9
    await freezeSubscription(staleCard, 'injury');
    const saved = await load(id);
    expect(saved.subscription.visitsLeft).toBe(9);
    expect(saved.subscription.freeze.active).toBe(true);
    expect(staleCard.subscription.visitsLeft).toBe(9); // об'єкт екрана оновлено
  });

  it('розморозка зі старої картки — теж від свіжих даних', async () => {
    const id = await memberWithSub();
    await freezeSubscription(await load(id), 'other');
    const staleCard = await load(id);
    const desk = await load(id);
    desk.subscription.visitsLeft = 3; // хтось змінив залишок напряму
    await put(STORES.clients, desk);
    expect(await unfreezeSubscription(staleCard)).toBe(0);
    const saved = await load(id);
    expect(saved.subscription.visitsLeft).toBe(3);
    expect(saved.subscription.freeze.active).toBe(false);
  });

  it('два входи з двох старих копій — списано обидва візити', async () => {
    const id = await memberWithSub();
    const a = await load(id);
    const b = await load(id);
    await checkIn(a);
    await checkIn(b);
    expect((await load(id)).subscription.visitsLeft).toBe(8);
  });

  it('два продажі занять зі старих копій картки — заняття складаються', async () => {
    const c = await newClient();
    const trainer = await addTrainer('Маргарита');
    const a = await load(c.id);
    const b = await load(c.id);
    await sellTrainerPackage(a, { sessions: 2, pricePerSession: 400, trainerId: trainer.id, method: 'cash' });
    await sellTrainerPackage(b, { sessions: 3, pricePerSession: 400, trainerId: trainer.id, method: 'cash' });
    const saved = await load(c.id);
    expect(saved.trainerPackage.sessionsLeft).toBe(5);
    expect(saved.trainerPackage.sessionsTotal).toBe(5);
  });

  it('скасування занять зі старої картки перевіряє свіжий залишок', async () => {
    const c = await newClient();
    const trainer = await addTrainer('Зоряна');
    await sellTrainerPackage(await load(c.id), { sessions: 2, pricePerSession: 400, trainerId: trainer.id, method: 'cash' });
    const staleCard = await load(c.id);
    await cancelTrainerSessions(await load(c.id), 2); // скасували з картки тренера
    await expect(cancelTrainerSessions(staleCard, 1)).rejects.toThrow(/Недостатньо занять/);
    expect((await load(c.id)).trainerPackage.sessionsLeft).toBe(0);
  });

  it('правка пакета чи абонемента не чіпає іншого', async () => {
    const id = await memberWithSub();
    const trainer = await addTrainer('Олег');
    await sellTrainerPackage(await load(id), { sessions: 4, pricePerSession: 400, trainerId: trainer.id, method: 'cash' });
    const staleCard = await load(id);
    await checkIn(await load(id));
    await editTrainerPackage(staleCard, { sessionsTotal: 4, sessionsLeft: 3 });
    const saved = await load(id);
    expect(saved.trainerPackage.sessionsLeft).toBe(3);
    expect(saved.subscription.visitsLeft).toBe(9);

    const staleSub = await load(id);
    await sellTrainerPackage(await load(id), { sessions: 1, pricePerSession: 400, trainerId: trainer.id, method: 'cash' });
    const s = staleSub.subscription;
    await editSubscription(staleSub, { title: 'Виправлено', startDate: s.startDate, endDate: s.endDate, visitsTotal: s.visitsTotal, visitsLeft: s.visitsLeft });
    const after = await load(id);
    expect(after.subscription.title).toBe('Виправлено');
    expect(after.trainerPackage.sessionsLeft).toBe(4);
  });

  it('форма редагування (updateClient з полями форми) не повертає старий абонемент', async () => {
    const id = await memberWithSub();
    const staleForm = await load(id);
    await checkIn(await load(id));
    await updateClient(id, () => ({ name: 'Нове імʼя', phone: '0500000000' }));
    const saved = await load(id);
    expect(saved.name).toBe('Нове імʼя');
    expect(saved.subscription.visitsLeft).toBe(9);
    expect(staleForm.subscription.visitsLeft).toBe(10);
  });

  it('зміна номера з форми — теж від свіжої копії', async () => {
    const id = await memberWithSub();
    await checkIn(await load(id));
    const newId = nextId();
    const saved = await renameClientCard(id, newId, { name: 'Перейменований' });
    expect(saved.subscription.visitsLeft).toBe(9);
    expect((await load(newId)).name).toBe('Перейменований');
  });

  it('updateClient: помилка перевірки — нічого не записано', async () => {
    const id = await memberWithSub();
    await expect(updateClient(id, () => { throw new Error('не можна'); })).rejects.toThrow('не можна');
    await expect(updateClient('HC-нема', () => ({ name: 'x' }))).rejects.toThrow(/не знайдено/);
    expect((await load(id)).subscription.visitsLeft).toBe(10);
  });
});
