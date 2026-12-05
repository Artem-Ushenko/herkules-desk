// Шар IndexedDB: схема, міграції, CRUD. Через обгортку idb (як у сестринському
// проєкті — Геркулес Шоп), контракт функцій той самий, що й у vanilla-версії.
// База локальна і єдина; жодних зовнішніх сервісів (розділ 1 специфікації).

import { openDB as idbOpenDB } from 'idb';

export const DB_NAME = 'herkules';
export const DB_VERSION = 3;

export const STORES = {
  clients: 'clients',
  visits: 'visits',
  payments: 'payments',
  tariffs: 'tariffs',
  shifts: 'shifts', // чергування адміністратора/рецепціоніста — облік/звітність, БЕЗ каси (розділ shifts.js)
  meta: 'meta', // службові записи: лічильник карток, handle папки бекапів, журнал дій адміністратора
  trainers: 'trainers', // реєстр тренерів — для вибору при продажу персональних занять
  trainerSessions: 'trainerSessions' // лог проведених персональних тренувань — облік для зп тренерів (TrainersScreen.jsx)
};

// Дозволені причини скасування оплати — той самий список, що й у сестринському
// проєкті (Геркулес Шоп), щоб причина мала однаковий сенс в обох застосунках.
export const CANCEL_REASONS = ['помилка', 'повернення', 'виправлення'];

let dbPromise = null;

// Міграції за версіями: switch без break — оновлення з будь-якої старої версії
// проходить усі наступні кроки. Нова версія схеми = новий case + інкремент DB_VERSION.
function migrate(db, oldVersion, transaction) {
  switch (oldVersion) {
    case 0: {
      db.createObjectStore(STORES.clients, { keyPath: 'id' });

      const visits = db.createObjectStore(STORES.visits, { keyPath: 'id' });
      visits.createIndex('clientId', 'clientId');
      visits.createIndex('checkIn', 'checkIn');
      // Відкриті візити позначаються полем open=1; при виході поле видаляється,
      // і запис зникає з індексу — «хто в залі» читається одним запитом
      visits.createIndex('open', 'open');

      const payments = db.createObjectStore(STORES.payments, { keyPath: 'id' });
      payments.createIndex('clientId', 'clientId');
      payments.createIndex('date', 'date');

      db.createObjectStore(STORES.tariffs, { keyPath: 'id' });
      db.createObjectStore(STORES.meta, { keyPath: 'key' });
      // falls through — нова БД (oldVersion 0) отримує й наступні кроки одразу
    }
    // v2: зміни чергування (shifts.js). shiftId на visits/payments — необов'язкове
    // поле (записи без відкритої зміни просто не потрапляють в індекс), тому
    // старі записи з БД v1 лишаються валідними без міграції даних.
    case 1: {
      db.createObjectStore(STORES.shifts, { keyPath: 'id' });
      transaction.objectStore(STORES.visits).createIndex('shiftId', 'shiftId');
      transaction.objectStore(STORES.payments).createIndex('shiftId', 'shiftId');
      // falls through
    }
    // v3: облік тренерів (subscriptions.js: sellTrainerPackage) — реєстр тренерів
    // + лог зарахованих персональних занять (для зп, TrainersScreen.jsx)
    case 2: {
      db.createObjectStore(STORES.trainers, { keyPath: 'id' });
      const trainerSessions = db.createObjectStore(STORES.trainerSessions, { keyPath: 'id' });
      trainerSessions.createIndex('trainerId', 'trainerId');
    }
  }
}

export function openDB() {
  if (dbPromise) return dbPromise;
  let rejectBlocked;
  const blockedPromise = new Promise((_, reject) => { rejectBlocked = reject; });
  const idbPromise = idbOpenDB(DB_NAME, DB_VERSION, {
    upgrade(db, oldVersion, newVersion, transaction) {
      migrate(db, oldVersion, transaction);
    },
    // Якщо інша вкладка оновить схему — закриваємось, щоб не блокувати її
    blocking() {
      idbPromise.then((db) => db.close());
    },
    blocked() {
      rejectBlocked(new Error('База заблокована іншою вкладкою'));
    }
  });
  dbPromise = Promise.race([idbPromise, blockedPromise]);
  return dbPromise;
}

// ── CRUD ──

export async function get(store, id) {
  const db = await openDB();
  return db.get(store, id);
}

export async function getAll(store) {
  const db = await openDB();
  return db.getAll(store);
}

export async function getAllByIndex(store, indexName, value) {
  const db = await openDB();
  return db.getAllFromIndex(store, indexName, value);
}

export async function put(store, record) {
  const db = await openDB();
  return db.put(store, record);
}

export async function remove(store, id) {
  const db = await openDB();
  return db.delete(store, id);
}

export async function clear(store) {
  const db = await openDB();
  return db.clear(store);
}

// ── Транзакції ──
// Кілька записів у різні сховища, що мають статись разом або не статись
// зовсім (продаж = абонемент + оплата, скасування = заняття + оплата,
// відновлення з бекапу тощо). fn отримує api з тими ж функціями, що й вище
// (get/getAll/getAllByIndex/put/remove/clear + getMeta/setMeta), але всі
// вони йдуть в одній транзакції IndexedDB: помилка будь-де всередині fn —
// і жодна зміна не потрапляє в базу.
// ВАЖЛИВО: усередині fn чекати (await) лише виклики цього api — будь-який
// інший await (fetch, інша транзакція, currentShiftId()) змусить IndexedDB
// закрити транзакцію достроково. Усе потрібне читати ДО withTransaction.
export async function withTransaction(storeNames, fn) {
  const db = await openDB();
  const tx = db.transaction(storeNames, 'readwrite');
  // Помилка транзакції повернеться з fn/нижче — тут лише щоб не було
  // «unhandled rejection», якщо до await tx.done справа не дійде
  tx.done.catch(() => {});
  const api = {
    get: (store, id) => tx.objectStore(store).get(id),
    getAll: (store) => tx.objectStore(store).getAll(),
    getAllByIndex: (store, indexName, value) => tx.objectStore(store).index(indexName).getAll(value),
    put: (store, record) => tx.objectStore(store).put(record),
    remove: (store, id) => tx.objectStore(store).delete(id),
    clear: (store) => tx.objectStore(store).clear(),
    getMeta: async (key, fallback = null) => {
      const rec = await tx.objectStore(STORES.meta).get(key);
      return rec ? rec.value : fallback;
    },
    setMeta: (key, value) => tx.objectStore(STORES.meta).put({ key, value })
  };
  let result;
  try {
    result = await fn(api);
  } catch (err) {
    try { tx.abort(); } catch { /* транзакцію вже завершено помилкою */ }
    throw err;
  }
  await tx.done;
  return result;
}

// ── Зміна картки клієнта ──
// Картка клієнта може бути відкрита на екрані довго, а тим часом клієнта
// сканують на стійці (списується візит), продають йому заняття тощо. Запис
// усього об'єкта з екрана повернув би старі значення. Тому зміни клієнта йдуть
// лише через updateClient: свіжа копія читається з бази в тій самій
// транзакції, change(fresh) повертає ЛИШЕ поля, які змінюються (або кидає
// помилку перевірки — тоді не пишеться нічого), решта лишається як у базі.
// t — транзакція виклику, якщо разом з клієнтом пишеться ще щось.
export async function updateClient(id, change, t) {
  if (!t) return withTransaction([STORES.clients], (tt) => updateClient(id, change, tt));
  const fresh = await t.get(STORES.clients, id);
  if (!fresh) throw new Error(`Клієнта ${id} не знайдено`);
  const updated = { ...fresh, ...(change(fresh) || {}) };
  await t.put(STORES.clients, updated);
  return updated;
}

// ── Службове ──

export async function getMeta(key, fallback = null) {
  const rec = await get(STORES.meta, key);
  return rec ? rec.value : fallback;
}

export function setMeta(key, value) {
  return put(STORES.meta, { key, value });
}

// Наступний номер картки: HC0001, HC0002… Лічильник у meta,
// щоб видалення клієнта не звільняло його номер.
export async function nextCardId(prefix) {
  const n = (await getMeta('cardCounter', 0)) + 1;
  await setMeta('cardCounter', n);
  return prefix + String(n).padStart(4, '0');
}

// Зміна номера картки (id — ключ сховища clients). Записи visits/payments
// зберігають clientId просто як поле (не каскад БД), тому їх треба
// перенести окремо; trainerSessions не мають індексу по clientId —
// перебираємо весь короткий лог. Штрихкод/QR на картці друкуються з
// client.id щоразу наново (ClientsScreen.printCard), тож повторний друк
// після перенумерації не потрібен окремо готувати.
// Одна транзакція: або картку перенесено разом з усією історією, або нічого
// (інакше збій посередині лишав клієнта під двома номерами з розірваною
// історією). patch — необов'язково: інші поля, змінені у формі редагування,
// накладаються на свіжу копію з бази (див. updateClient) в тій самій транзакції.
export async function renameClientCard(oldId, newId, patch = {}) {
  return withTransaction([STORES.clients, STORES.visits, STORES.payments, STORES.trainerSessions], async (t) => {
    const client = await t.get(STORES.clients, oldId);
    if (!client) throw new Error(`Картка ${oldId} не знайдена`);
    if (await t.get(STORES.clients, newId)) throw new Error(`Картка ${newId} вже зайнята`);
    const [visits, payments, sessions] = await Promise.all([
      t.getAllByIndex(STORES.visits, 'clientId', oldId),
      t.getAllByIndex(STORES.payments, 'clientId', oldId),
      t.getAll(STORES.trainerSessions)
    ]);
    const record = { ...client, ...patch, id: newId };
    await t.put(STORES.clients, record);
    for (const v of visits) await t.put(STORES.visits, { ...v, clientId: newId });
    for (const p of payments) await t.put(STORES.payments, { ...p, clientId: newId });
    for (const s of sessions.filter((s) => s.clientId === oldId)) await t.put(STORES.trainerSessions, { ...s, clientId: newId });
    await t.remove(STORES.clients, oldId);
    return record;
  });
}

// Новий клієнт з карткою, відсканованою на стійці (DeskScreen: UnknownCardForm).
// Якщо номер у форматі авто-номера (HC####) — лічильник піднімається в тій
// самій транзакції: інакше збій між записами давав би nextCardId() цей самий
// номер і тихий перезапис клієнта (див. herkules-cardid-collision-bug).
export async function createClientWithCard(client, prefix) {
  return withTransaction([STORES.clients, STORES.meta], async (t) => {
    if (await t.get(STORES.clients, client.id)) throw new Error(`Картка ${client.id} вже зайнята`);
    await t.put(STORES.clients, client);
    const m = new RegExp(`^${prefix}(\\d+)$`).exec(client.id);
    if (m) {
      const n = parseInt(m[1], 10);
      if (n > (await t.getMeta('cardCounter', 0))) await t.setMeta('cardCounter', n);
    }
    return client;
  });
}

// Видалення клієнта зі знеособленням історії (розділ 8, персональні дані).
// Картка клієнта (ім'я, телефон, дата народження, медичні нотатки, згода)
// видаляється повністю. Візити, оплати й зараховані заняття з тренером
// лишаються — інакше «тихо» зменшувались би виторг і зарплата тренерів за
// минулі місяці, — але без жодних особистих даних: номер картки замінюється
// випадковим DEL-…, ім'я в записах занять — на «Видалений клієнт». Звільнений
// номер картки можна видати новому клієнту — чужа історія до нього не
// прив'яжеться. Одна транзакція: або знеособлено все, або нічого.
export const DELETED_CLIENT_PREFIX = 'DEL-';
export const DELETED_CLIENT_NAME = 'Видалений клієнт';

export function isDeletedClientId(id) {
  return typeof id === 'string' && id.startsWith(DELETED_CLIENT_PREFIX);
}

export async function deleteClientAnonymized(id) {
  const anonId = DELETED_CLIENT_PREFIX + crypto.randomUUID().slice(0, 8);
  return withTransaction([STORES.clients, STORES.visits, STORES.payments, STORES.trainerSessions, STORES.meta], async (t) => {
    if (!(await t.get(STORES.clients, id))) throw new Error(`Клієнта ${id} не знайдено`);
    const [visits, payments, sessions, adminLog] = await Promise.all([
      t.getAllByIndex(STORES.visits, 'clientId', id),
      t.getAllByIndex(STORES.payments, 'clientId', id),
      t.getAll(STORES.trainerSessions),
      t.getMeta('adminLog', [])
    ]);
    for (const v of visits) await t.put(STORES.visits, { ...v, clientId: anonId });
    for (const p of payments) await t.put(STORES.payments, { ...p, clientId: anonId });
    for (const l of sessions.filter((l) => l.clientId === id)) {
      await t.put(STORES.trainerSessions, { ...l, clientId: anonId, clientName: DELETED_CLIENT_NAME });
    }
    // Журнал дій адміністратора теж посилається на номер картки
    if (adminLog.some((e) => e.details?.clientId === id)) {
      await t.setMeta('adminLog', adminLog.map((e) => (e.details?.clientId === id ? { ...e, details: { ...e.details, clientId: anonId } } : e)));
    }
    await t.remove(STORES.clients, id);
    return anonId;
  });
}

// Службові записи (meta), що входять у бекап — це дані клубу, а не пристрою:
// лічильник карток, список співробітників, ціна заняття з тренером, журнал
// дій адміністратора. НЕ входять навмисно:
// - cloudReport (адреса й токен Telegram-звітів) — секрет, а файли бекапу
//   лежать на Google Диску; після відновлення на новому ПК вводиться заново;
// - backupDirHandle, lastBackupAt — прив'язані до конкретного ПК і браузера;
// - expiryReminderDismissedShiftId — тимчасова позначка банера нагадувань.

// Повний знімок бази для бекапу (розділ 6)
export async function exportSnapshot() {
  const [clients, visits, payments, tariffs, shifts, trainers, trainerSessions] = await Promise.all([
    getAll(STORES.clients),
    getAll(STORES.visits),
    getAll(STORES.payments),
    getAll(STORES.tariffs),
    getAll(STORES.shifts),
    getAll(STORES.trainers),
    getAll(STORES.trainerSessions)
  ]);
  return {
    format: 'herkules-backup',
    schemaVersion: DB_VERSION,
    exportedAt: new Date().toISOString(),
    cardCounter: await getMeta('cardCounter', 0),
    staffList: await getMeta('staffList', []),
    // null — ціну не змінювали (діє DEFAULT_TRAINER_PRICE), при відновленні
    // поточне значення теж не чіпається
    trainerPrice: await getMeta('trainerPrice', null),
    adminLog: await getMeta('adminLog', []),
    clients, visits, payments, tariffs, shifts, trainers, trainerSessions
  };
}

// Заміна бази вмістом знімка (відновлення з бекапу)
// Одна транзакція: зіпсований чи неповний файл (запис без id, обірваний
// масив) не лишає базу наполовину очищеною — якщо щось не записалось,
// поточна база лишається як була.
export async function importSnapshot(snap) {
  if (snap.format !== 'herkules-backup') throw new Error('Це не файл бекапу Геркулеса');
  const stores = [STORES.clients, STORES.visits, STORES.payments, STORES.tariffs, STORES.shifts, STORES.trainers, STORES.trainerSessions];
  await withTransaction([...stores, STORES.meta], async (t) => {
    for (const store of stores) await t.clear(store);
    for (const c of snap.clients) await t.put(STORES.clients, c);
    for (const v of snap.visits) await t.put(STORES.visits, v);
    for (const p of snap.payments) await t.put(STORES.payments, p);
    for (const tr of snap.tariffs) await t.put(STORES.tariffs, tr);
    // v1-бекапи (до появи чергувань) не мають shifts/staffList, v2 — trainers/trainerSessions;
    // старіші файли приймаються як порожні
    for (const s of snap.shifts || []) await t.put(STORES.shifts, s);
    for (const tr of snap.trainers || []) await t.put(STORES.trainers, tr);
    for (const l of snap.trainerSessions || []) await t.put(STORES.trainerSessions, l);
    await t.setMeta('cardCounter', snap.cardCounter || 0);
    await t.setMeta('staffList', snap.staffList || []);
    // Бекапи, зроблені до 05.12.2026, ціни заняття й журналу не мають —
    // тоді поточні значення на цьому ПК лишаються як були
    if (snap.trainerPrice != null) await t.setMeta('trainerPrice', snap.trainerPrice);
    if (Array.isArray(snap.adminLog)) await t.setMeta('adminLog', snap.adminLog);
  });
}
