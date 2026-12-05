// Екран «Клієнти»: реєстр із фільтрами і картка клієнта.
// Маршрути: #clients — список, #clients/HC0001 — картка, #clients/new — форма.

import { useEffect, useState } from 'react';
import { CONFIG } from '../config.js';
import { STORES, get, getAll, getAllByIndex, put, nextCardId, renameClientCard, deleteClientAnonymized, updateClient } from '../db.js';
import { evaluateAccess, formatDate, toISODate } from '../access.js';
import { listOpenVisits } from '../visits.js';
import {
  sellSubscription, freezeSubscription, unfreezeSubscription, editSubscription, FREEZE_REASONS,
  getTrainerPrice, sellTrainerPackage, cancelTrainerSessions, editTrainerPackage, getTrainers
} from '../subscriptions.js';
import { barcodeSVG } from '../barcode.js';
import { qrSVG } from '../qr.js';
import { fmtMoney, fmtDateTime, downloadCSV, paymentMethodLabel } from '../utils.js';
import ArmedButton from '../components/ArmedButton.jsx';

const TYPE_LABELS = { member: 'Клієнт', guest: 'Гість' };

const FILTERS = {
  all: 'Усі',
  active: 'Активні',
  expiring: 'Спливають',
  expired: 'Прострочені',
  veterans: 'Ветерани',
  guests: 'Гості',
  ingym: 'Зараз у залі',
  archived: 'Архів'
};

function subStatus(c) {
  if (c.type !== 'member') return { text: '—', level: 'none' };
  if (!c.subscription) return { text: 'Немає', level: 'deny' };
  const d = evaluateAccess(c);
  const s = c.subscription;
  if (s.freeze.active) return { text: `Заморожено з ${formatDate(s.freeze.since)}`, level: 'warn' };
  if (!d.allow) return { text: d.reason, level: 'deny' };
  const visits = s.visitsLeft === null ? 'безліміт' : s.visitsLeft + ' візит(и)';
  return { text: `до ${formatDate(s.endDate)} · ${visits}`, level: d.level === 'warn' ? 'warn' : 'ok' };
}

function exportClientsCSV(clients, withMedical) {
  const head = ['Картка', 'Імʼя', 'Телефон', 'Тип', 'Ветеран', 'Дата народження', 'Згода з', 'Абонемент', 'Діє до', 'Візитів'];
  if (withMedical) head.push('Медичні нотатки');
  const rows = [head];
  for (const c of clients) {
    const r = [c.id, c.name, c.phone, TYPE_LABELS[c.type], c.isVeteran ? 'так' : '', c.birthday,
      formatDate(c.consentAt?.slice(0, 10)), c.subscription?.title || '', formatDate(c.subscription?.endDate || ''),
      c.subscription ? (c.subscription.visitsLeft ?? 'безліміт') : ''];
    if (withMedical) r.push(c.medicalNotes);
    rows.push(r);
  }
  downloadCSV(withMedical ? 'клієнти-з-меднотатками.csv' : 'клієнти.csv', rows);
}

// Друк клубної картки 86×54 мм (розділ 7) — імперативно, поза React-деревом
function printCard(client) {
  const area = document.getElementById('print-area');
  area.innerHTML = `
    <div class="club-card">
      <div class="cc-club">${CONFIG.CLUB_NAME}</div>
      <div class="cc-name"></div>
      <div class="cc-barcode">${barcodeSVG(CONFIG.BARCODE_TYPE, client.id, { height: 46 })}</div>
      <div class="cc-number">${client.id}</div>
      <div class="cc-qr">${qrSVG(client.id)}</div>
      <div class="cc-address">${CONFIG.CLUB_ADDRESS}</div>
    </div>
  `;
  area.querySelector('.cc-name').textContent = client.name;
  window.print();
}

export default function ClientsScreen({ param }) {
  if (param === 'new') {
    return <ClientForm key="new" client={null} onDone={(saved) => { location.hash = '#clients/' + saved.id; }} />;
  }
  if (param) {
    return <ClientCard key={param} id={param} />;
  }
  return <ClientsList key="list" />;
}

function ClientsList() {
  const [clients, setClients] = useState([]);
  const [inGymIds, setInGymIds] = useState(new Set());
  const [filter, setFilter] = useState('all');
  const [search, setSearch] = useState('');

  useEffect(() => {
    (async () => {
      const [cs, open] = await Promise.all([getAll(STORES.clients), listOpenVisits()]);
      setClients(cs);
      setInGymIds(new Set(open.map((v) => v.clientId)));
    })();
  }, []);

  const visible = clients.filter((c) => {
    if (filter !== 'archived' && c.archivedAt) return false;
    const d = () => evaluateAccess(c);
    switch (filter) {
      case 'active': return c.type === 'member' && d().allow;
      case 'expiring': return c.type === 'member' && d().level === 'warn';
      case 'expired': return c.type === 'member' && !d().allow;
      case 'veterans': return c.isVeteran;
      case 'guests': return c.type === 'guest';
      case 'ingym': return inGymIds.has(c.id);
      case 'archived': return !!c.archivedAt;
      default: return true;
    }
  }).filter((c) => {
    if (!search) return true;
    const q = search.toLowerCase();
    return c.name.toLowerCase().includes(q) || c.phone.includes(q) || c.id.toLowerCase().includes(q);
  }).sort((a, b) => a.name.localeCompare(b.name, 'uk'));

  return (
    <>
      <div className="toolbar">
        <input className="search" placeholder="Пошук: імʼя / телефон / картка" value={search} onChange={(e) => setSearch(e.target.value)} />
        <select value={filter} onChange={(e) => setFilter(e.target.value)}>
          {Object.entries(FILTERS).map(([k, label]) => <option key={k} value={k}>{label}</option>)}
        </select>
        <a className="btn btn-primary" href="#clients/new">+ Додати клієнта</a>
        <button type="button" onClick={() => exportClientsCSV(visible, false)}>Експорт CSV</button>
        {/* Меднотатки — дані про здоровʼя: окрема кнопка з попередженням (розділ 8) */}
        <ArmedButton label="Експорт із меднотатками" confirmLabel="⚠ Це чутливі дані про здоровʼя — точно?" onConfirm={() => exportClientsCSV(visible, true)} />
      </div>

      <table className="data-table">
        <thead>
          <tr>{['Картка', 'Імʼя', 'Телефон', 'Тип', 'Абонемент', ''].map((t) => <th key={t}>{t}</th>)}</tr>
        </thead>
        <tbody>
          {visible.map((c) => {
            const st = subStatus(c);
            return (
              <tr key={c.id} onClick={() => { location.hash = '#clients/' + c.id; }}>
                <td className="mono">{c.id}</td>
                <td>
                  <b>{c.name}</b>
                  {c.isVeteran && <span className="badge vet">ветеран</span>}
                  {c.medicalNotes && <span className="badge med" title="Є медичні нотатки">⚕</span>}
                </td>
                <td>{c.phone}</td>
                <td>{TYPE_LABELS[c.type]}</td>
                <td className={'status-' + st.level}>{st.text}</td>
                <td>{inGymIds.has(c.id) ? '🟢 у залі' : ''}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {!visible.length && <p className="stub">Нікого не знайдено</p>}
    </>
  );
}

function Flash({ flash }) {
  if (!flash) return null;
  return <div className={'banner ' + (flash.isError ? 'warn-banner' : 'ok-banner')}>{flash.message}</div>;
}

// Пакет персональних тренувань — окрема послуга поза клубним абонементом
// (client.subscription): продаж не заміняє й не продовжує абонемент, кількість
// занять вказується щоразу при продажу, ціна за заняття тягнеться з Налаштувань
// (subscriptions.js: getTrainerPrice), але може бути змінена тут перед продажем.
// Усі куплені заняття зараховуються тренеру одразу при оплаті (без окремого
// підтвердження проведення) — «Скасувати» повертає їх, якщо частина не
// відбудеться; той самий cancelTrainerSessions доступний і з картки тренера
// (TrainerCard.jsx) для будь-якого її клієнта.
function TrainerBox({ client, reload, flashMsg }) {
  const pkg = client.trainerPackage;
  const [price, setPrice] = useState(null);
  const [trainers, setTrainers] = useState([]);
  const [sessions, setSessions] = useState('1');
  const [trainerId, setTrainerId] = useState('');
  const [method, setMethod] = useState('cash');
  const [splitPay, setSplitPay] = useState(false);
  const [cashAmount, setCashAmount] = useState('');
  const [cardAmount, setCardAmount] = useState('');
  const [cancelCount, setCancelCount] = useState('1');
  const [editingPkg, setEditingPkg] = useState(false);
  const [pkgTotal, setPkgTotal] = useState('');
  const [pkgLeft, setPkgLeft] = useState('');

  useEffect(() => { getTrainerPrice().then(setPrice); }, []);
  useEffect(() => { getTrainers().then(setTrainers); }, []);
  useEffect(() => { if (pkg?.trainerId) setTrainerId(pkg.trainerId); }, [pkg?.trainerId]);

  if (client.type !== 'member' || price === null) return null;

  const active = trainers.filter((t) => !t.archivedAt);
  const perSession = Number(price) || 0;
  const count = Math.max(0, Math.round(Number(sessions)) || 0);
  const total = perSession * count;
  const splitCash = Number(cashAmount) || 0;
  const splitCard = Number(cardAmount) || 0;
  const splitDelta = splitCash + splitCard - total;
  const cancelN = Math.max(0, Math.round(Number(cancelCount)) || 0);

  const cancelSessions = async (n) => {
    try {
      await cancelTrainerSessions(client, n);
      setCancelCount('1');
      reload();
    } catch (e) { flashMsg(e.message, true); }
  };

  const openEditPkg = () => {
    setPkgTotal(String(pkg.sessionsTotal));
    setPkgLeft(String(pkg.sessionsLeft));
    setEditingPkg(true);
  };

  const saveEditPkg = async () => {
    try {
      await editTrainerPackage(client, { sessionsTotal: pkgTotal, sessionsLeft: pkgLeft });
      setEditingPkg(false);
      reload();
    } catch (e) { flashMsg(e.message, true); }
  };

  const sell = async () => {
    try {
      if (splitPay) {
        await sellTrainerPackage(client, { sessions: count, pricePerSession: perSession, trainerId, cashAmount: splitCash, cardAmount: splitCard });
      } else {
        await sellTrainerPackage(client, { sessions: count, pricePerSession: perSession, trainerId, method });
      }
      setSplitPay(false);
      setSessions('1');
      reload();
    } catch (e) { flashMsg(e.message, true); }
  };

  return (
    <>
      <h2 style={{ marginTop: '1.25rem' }}>Тренер (персональні заняття)</h2>
      {pkg ? (
        <>
          {editingPkg ? (
            <div className="inline-form">
              <label>Всього: <input type="number" min={0} style={{ width: 70 }}
                value={pkgTotal} onChange={(e) => setPkgTotal(e.target.value)} /></label>
              <label>Залишок: <input type="number" min={0} style={{ width: 70 }}
                value={pkgLeft} onChange={(e) => setPkgLeft(e.target.value)} /></label>
              <button type="button" className="btn-primary" onClick={saveEditPkg}>Зберегти</button>
              <button type="button" onClick={() => setEditingPkg(false)}>Скасувати</button>
            </div>
          ) : (
            <>
              <div className={'sub-info status-' + (pkg.sessionsLeft > 0 ? 'ok' : 'deny')}>
                <div className="sub-title">Пакет тренувань · {pkg.trainerName || '—'}</div>
                <div>Зараховано тренеру: {pkg.sessionsLeft} з {pkg.sessionsTotal}</div>
                <div className="muted">Ціна за заняття: {fmtMoney(pkg.pricePerSession)}</div>
              </div>
              <button type="button" className="small" onClick={openEditPkg}>✏️ Виправити кількість (тимчасово)</button>
            </>
          )}
          {pkg.sessionsLeft > 0 && (
            <div className="inline-form" style={{ marginTop: 8 }}>
              <span className="muted">Скасувати заняття:</span>
              <input
                type="number" min={1} max={pkg.sessionsLeft} style={{ width: 70 }}
                value={cancelCount} onChange={(e) => setCancelCount(e.target.value)}
              />
              <button
                type="button" className="small"
                disabled={cancelN < 1 || cancelN > pkg.sessionsLeft}
                onClick={() => cancelSessions(cancelN)}
              >Скасувати</button>
              <ArmedButton
                label="Скасувати весь пакет"
                confirmLabel={`Скасувати всі ${pkg.sessionsLeft} занять?`}
                onConfirm={() => cancelSessions(pkg.sessionsLeft)}
              />
            </div>
          )}
        </>
      ) : (
        <p className="muted">Пакету тренувань ще немає</p>
      )}

      <h3>{pkg ? 'Докупити тренування' : 'Продати тренування'}</h3>
      {!active.length ? (
        <p className="muted">Немає тренерів — додайте у вкладці <a href="#trainers">Тренери</a></p>
      ) : (
      <div className="sell-form">
        <label>Тренер:{' '}
          <select value={trainerId} onChange={(e) => setTrainerId(e.target.value)}>
            <option value="">— оберіть тренера —</option>
            {active.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
          </select>
        </label>
        <label>Кількість занять:{' '}
          <input type="number" min={1} style={{ width: 80 }} value={sessions} onChange={(e) => setSessions(e.target.value)} />
        </label>
        <span className="muted">× {fmtMoney(perSession)} = {fmtMoney(total)}</span>
        {!splitPay ? (
          <select value={method} onChange={(e) => setMethod(e.target.value)}>
            <option value="cash">Готівка</option>
            <option value="card">Картка</option>
          </select>
        ) : (
          <>
            <div className="cash-count-row" style={{ marginTop: 0 }}>
              <label>Готівкою</label>
              <input type="number" inputMode="numeric" min="0" value={cashAmount} onChange={(e) => setCashAmount(e.target.value)} />
            </div>
            <div className="cash-count-row" style={{ marginTop: 0 }}>
              <label>Карткою</label>
              <input type="number" inputMode="numeric" min="0" value={cardAmount} onChange={(e) => setCardAmount(e.target.value)} />
            </div>
            <p className={'cash-delta ' + (splitDelta === 0 ? 'ok' : 'bad')}>
              {splitDelta === 0 ? '✓ Сходиться з сумою' : `Δ ${splitDelta > 0 ? '+' : ''}${fmtMoney(splitDelta)} до суми`}
            </p>
          </>
        )}
        <button type="button" className="small" onClick={() => {
          setSplitPay(!splitPay);
          if (!splitPay) { setCashAmount(String(total)); setCardAmount('0'); }
        }}>
          {splitPay ? '← Один спосіб оплати' : 'Розділити оплату (готівка + картка)'}
        </button>
        <button
          type="button"
          className="btn-primary"
          disabled={count < 1 || !trainerId || (splitPay && splitDelta !== 0)}
          onClick={sell}
        >Продати</button>
      </div>
      )}
    </>
  );
}

function ClientCard({ id }) {
  const [client, setClient] = useState(undefined); // undefined = завантаження
  const [editing, setEditing] = useState(false);
  const [visits, setVisits] = useState([]);
  const [payments, setPayments] = useState([]);
  const [tariffs, setTariffs] = useState([]);
  const [flash, setFlash] = useState(null);
  const [tariffId, setTariffId] = useState('');
  const [method, setMethod] = useState('cash');
  const [splitPay, setSplitPay] = useState(false);
  const [cashAmount, setCashAmount] = useState('');
  const [cardAmount, setCardAmount] = useState('');
  const [startDate, setStartDate] = useState(toISODate(new Date()));
  const [freezeReason, setFreezeReason] = useState('service');
  const [editingSub, setEditingSub] = useState(false);
  const [subTitle, setSubTitle] = useState('');
  const [subStart, setSubStart] = useState('');
  const [subEnd, setSubEnd] = useState('');
  const [subVisitsTotal, setSubVisitsTotal] = useState('');
  const [subVisitsLeft, setSubVisitsLeft] = useState('');

  const flashMsg = (message, isError = false) => {
    setFlash({ message, isError });
    setTimeout(() => setFlash(null), 4000);
  };

  const openEditSub = (sub) => {
    setSubTitle(sub.title);
    setSubStart(sub.startDate);
    setSubEnd(sub.endDate);
    setSubVisitsTotal(sub.visitsTotal === null ? '' : String(sub.visitsTotal));
    setSubVisitsLeft(sub.visitsLeft === null ? '' : String(sub.visitsLeft));
    setEditingSub(true);
  };

  const saveEditSub = async () => {
    try {
      await editSubscription(client, {
        title: subTitle.trim(),
        startDate: subStart,
        endDate: subEnd,
        visitsTotal: subVisitsTotal === '' ? null : Number(subVisitsTotal),
        visitsLeft: subVisitsTotal === '' ? null : Number(subVisitsLeft)
      });
      setEditingSub(false);
      load();
    } catch (err) { flashMsg(err.message, true); }
  };

  const load = async () => {
    const c = await get(STORES.clients, id);
    setClient(c);
    if (!c) return;
    const [vs, ps, ts] = await Promise.all([
      getAllByIndex(STORES.visits, 'clientId', id),
      getAllByIndex(STORES.payments, 'clientId', id),
      getAll(STORES.tariffs)
    ]);
    vs.sort((a, b) => b.checkIn - a.checkIn);
    ps.sort((a, b) => b.date.localeCompare(a.date));
    setVisits(vs);
    setPayments(ps);
    setTariffs(ts);
  };

  useEffect(() => { load(); }, [id]); // eslint-disable-line react-hooks/exhaustive-deps

  if (client === undefined) return null;

  if (client === null) {
    return (
      <ClientForm client={null} presetId={id} onDone={(saved) => {
        if (saved.id === id) load();
        else location.hash = '#clients/' + saved.id;
      }} />
    );
  }

  if (editing) {
    return <ClientForm client={client} onDone={(saved) => {
      setEditing(false);
      if (saved.id === id) load();
      else location.hash = '#clients/' + saved.id;
    }} onBack={() => setEditing(false)} />;
  }

  const s = client.subscription;
  const decision = client.type === 'member' && s ? evaluateAccess(client) : null;
  const available = tariffs.filter((t) => !t.forVeterans || client.isVeteran);

  return (
    <>
      <div className="card-head">
        <a href="#clients" className="btn">← Реєстр</a>
        <h1>{client.name} <span className="mono muted">{client.id}</span></h1>
        <span className="badge">{TYPE_LABELS[client.type]}</span>
        {client.isVeteran && <span className="badge vet">ветеран</span>}
        {client.archivedAt && <span className="badge med">в архіві</span>}
        <span className="spacer" />
        <button type="button" onClick={() => printCard(client)}>🖨 Друк картки</button>
        <button type="button" className="btn" onClick={() => setEditing(true)}>Редагувати</button>
      </div>

      {/* Медичні нотатки — ПЕРШИМИ: тренер має побачити обмеження до заняття (5.2) */}
      <div className={'medical' + (client.medicalNotes ? ' has-notes' : '')}>
        <b>⚕ Медичні нотатки: </b>{client.medicalNotes || 'немає'}
      </div>

      {!client.consentAt && (
        <div className="banner warn-banner">
          ⚠ Згоду на обробку персональних даних не зафіксовано — обовʼязково до першого візиту.{' '}
          <button type="button" className="btn-primary" onClick={async () => {
            await updateClient(client.id, () => ({ consentAt: new Date().toISOString() }));
            load();
          }}>Зафіксувати згоду</button>
        </div>
      )}

      <div className="card-grid">
        <div className="box">
          <h2>Абонемент</h2>
          <Flash flash={flash} />
          {client.type !== 'member' ? (
            <p className="muted">
              Гість: прийшов від власника залу — без абонемента і без оплати входу.
            </p>
          ) : s ? (
            <>
              {editingSub ? (
                <div className="inline-form wrap">
                  <input type="text" placeholder="Назва" value={subTitle} onChange={(e) => setSubTitle(e.target.value)} />
                  <label>Початок: <input type="date" value={subStart} onChange={(e) => setSubStart(e.target.value)} /></label>
                  <label>Кінець: <input type="date" value={subEnd} onChange={(e) => setSubEnd(e.target.value)} /></label>
                  <input type="number" placeholder="Візитів всього (порожньо = безліміт)" min={0}
                    value={subVisitsTotal} onChange={(e) => setSubVisitsTotal(e.target.value)} />
                  <input type="number" placeholder="Залишок візитів" min={0} disabled={subVisitsTotal === ''}
                    value={subVisitsTotal === '' ? '' : subVisitsLeft} onChange={(e) => setSubVisitsLeft(e.target.value)} />
                  <button type="button" className="btn-primary" onClick={saveEditSub}>Зберегти</button>
                  <button type="button" onClick={() => setEditingSub(false)}>Скасувати</button>
                </div>
              ) : (
                <>
                  <div className={'sub-info status-' + (s.freeze.active || !decision.allow ? 'deny' : decision.level)}>
                    <div className="sub-title">{s.title}</div>
                    <div>Діє: {formatDate(s.startDate)} — {formatDate(s.endDate)}</div>
                    <div>{s.visitsLeft === null ? 'Безліміт' : `Візитів: ${s.visitsLeft} з ${s.visitsTotal}`}</div>
                    {s.freeze.active
                      ? <div>❄ Заморожено з {formatDate(s.freeze.since)} ({FREEZE_REASONS[s.freeze.reason]})</div>
                      : <div className="muted">Заморозка: використано {s.freeze.daysUsed} з {CONFIG.MAX_FREEZE_DAYS} дн. (служба — без ліміту)</div>}
                  </div>
                  <button type="button" className="small" onClick={() => openEditSub(s)}>✏️ Редагувати абонемент</button>
                </>
              )}
              {s.freeze.active ? (
                <button type="button" className="btn-primary" onClick={async () => {
                  await unfreezeSubscription(client);
                  load();
                }}>☀ Розморозити</button>
              ) : (
                <div className="inline-form">
                  <select value={freezeReason} onChange={(e) => setFreezeReason(e.target.value)}>
                    {Object.entries(FREEZE_REASONS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                  </select>
                  <button type="button" onClick={async () => {
                    try {
                      await freezeSubscription(client, freezeReason);
                      load();
                    } catch (err) { flashMsg(err.message, true); }
                  }}>❄ Заморозити</button>
                </div>
              )}
            </>
          ) : (
            <p className="muted">Немає абонемента</p>
          )}

          {client.type === 'member' && (
            <>
              <h3>{s ? 'Продати новий' : 'Продати абонемент'}</h3>
              {!tariffs.length ? (
                <p className="muted">Немає тарифів — додайте у <a href="#settings">Налаштуваннях</a></p>
              ) : (() => {
                const selectedTariff = available.find((t) => t.id === (tariffId || available[0]?.id));
                const splitCash = Number(cashAmount) || 0;
                const splitCard = Number(cardAmount) || 0;
                const splitDelta = selectedTariff ? splitCash + splitCard - selectedTariff.price : 0;
                return (
                  <div className="sell-form">
                    <select value={tariffId || available[0]?.id || ''} onChange={(e) => setTariffId(e.target.value)}>
                      {available.map((t) => (
                        <option key={t.id} value={t.id}>{t.title} — {fmtMoney(t.price)} ({t.visits ?? 'безліміт'} віз., {t.days} дн.)</option>
                      ))}
                    </select>
                    {!splitPay ? (
                      <select value={method} onChange={(e) => setMethod(e.target.value)}>
                        <option value="cash">Готівка</option>
                        <option value="card">Картка</option>
                      </select>
                    ) : (
                      <>
                        <div className="cash-count-row" style={{ marginTop: 0 }}>
                          <label>Готівкою</label>
                          <input type="number" inputMode="numeric" min="0" value={cashAmount} onChange={(e) => setCashAmount(e.target.value)} />
                        </div>
                        <div className="cash-count-row" style={{ marginTop: 0 }}>
                          <label>Карткою</label>
                          <input type="number" inputMode="numeric" min="0" value={cardAmount} onChange={(e) => setCardAmount(e.target.value)} />
                        </div>
                        {selectedTariff && (
                          <p className={'cash-delta ' + (splitDelta === 0 ? 'ok' : 'bad')}>
                            {splitDelta === 0
                              ? '✓ Сходиться з ціною тарифу'
                              : `Δ ${splitDelta > 0 ? '+' : ''}${fmtMoney(splitDelta)} до ціни тарифу`}
                          </p>
                        )}
                      </>
                    )}
                    <button type="button" className="small" onClick={() => {
                      setSplitPay(!splitPay);
                      if (!splitPay && selectedTariff) { setCashAmount(String(selectedTariff.price)); setCardAmount('0'); }
                    }}>
                      {splitPay ? '← Один спосіб оплати' : 'Розділити оплату (готівка + картка)'}
                    </button>
                    <label>Початок: <input type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)} /></label>
                    <button
                      type="button"
                      className="btn-primary"
                      disabled={splitPay && splitDelta !== 0}
                      onClick={async () => {
                        if (!selectedTariff) return;
                        try {
                          if (splitPay) {
                            await sellSubscription(client, selectedTariff, { startDate, cashAmount: splitCash, cardAmount: splitCard });
                          } else {
                            await sellSubscription(client, selectedTariff, { startDate, method });
                          }
                          setSplitPay(false);
                          load();
                        } catch (e) {
                          flashMsg(e.message, true);
                        }
                      }}
                    >Продати</button>
                  </div>
                );
              })()}
            </>
          )}

          {client.type === 'member' && <TrainerBox client={client} reload={load} flashMsg={flashMsg} />}
        </div>

        <div className="box">
          <h2>Візити ({visits.length})</h2>
          <table className="data-table compact">
            <tbody>
              {visits.slice(0, 15).map((v) => (
                <tr key={v.id}>
                  <td>{fmtDateTime(v.checkIn)}</td>
                  <td>{v.checkOut ? '→ ' + new Date(v.checkOut).toLocaleTimeString('uk', { hour: '2-digit', minute: '2-digit' }) : 'у залі'}</td>
                  <td>{v.autoClosed && <span className="badge med">автозакрито</span>}</td>
                  <td className="muted">{v.subscriptionTitle}</td>
                </tr>
              ))}
            </tbody>
          </table>

          <h2>Оплати ({payments.length})</h2>
          <table className="data-table compact">
            <tbody>
              {payments.slice(0, 15).map((p) => (
                <tr key={p.id}>
                  <td>{fmtDateTime(p.date)}</td>
                  <td>{p.item}</td>
                  <td className={p.amount < 0 ? 'status-deny' : ''}>{fmtMoney(p.amount)}</td>
                  <td className="muted">{paymentMethodLabel(p)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <div className="box danger-zone">
        {client.archivedAt ? (
          <button type="button" onClick={async () => { await updateClient(client.id, () => ({ archivedAt: null })); load(); }}>Повернути з архіву</button>
        ) : (
          <button type="button" onClick={async () => { await updateClient(client.id, () => ({ archivedAt: new Date().toISOString() })); load(); }}>В архів</button>
        )}
        {/* Видалення зі знеособленням історії — розділ 8 про персональні дані (db.js: deleteClientAnonymized) */}
        <ArmedButton
          label="Видалити назавжди"
          title="Імʼя, телефон, медичні нотатки та інші особисті дані буде стерто. Оплати, візити й заняття з тренером лишаться у звітах як «Видалений клієнт» — виторг і зарплата тренерів за минулі місяці не зміняться."
          confirmLabel="⚠ Стерти особисті дані клієнта назавжди? Оплати й візити лишаться у звітах без імені. Це незворотно"
          onConfirm={async () => {
            await deleteClientAnonymized(id);
            location.hash = '#clients';
          }}
        />
      </div>
    </>
  );
}

function ClientForm({ client, presetId = '', onDone, onBack }) {
  const isNew = !client;
  const c = client || {
    id: presetId, type: 'member', name: '', phone: '', birthday: '', isVeteran: false,
    medicalNotes: '', consentAt: '', createdAt: '', archivedAt: null, subscription: null
  };
  const [id, setId] = useState(c.id);
  const [type, setType] = useState(c.type);
  const [name, setName] = useState(c.name);
  const [phone, setPhone] = useState(c.phone);
  const [birthday, setBirthday] = useState(c.birthday);
  const [isVeteran, setIsVeteran] = useState(c.isVeteran);
  const [medicalNotes, setMedicalNotes] = useState(c.medicalNotes);
  const [consent, setConsent] = useState(!!c.consentAt);
  const [error, setError] = useState('');

  const submit = async (e) => {
    e.preventDefault();
    let finalId = id.trim().toUpperCase();
    if (isNew) {
      if (!finalId) finalId = await nextCardId(CONFIG.CARD_PREFIX);
      else if (await get(STORES.clients, finalId)) {
        setError(`Картка ${finalId} вже зайнята`);
        return;
      }
    } else {
      if (!finalId) {
        setError('Номер картки не може бути порожнім');
        return;
      }
      if (finalId !== c.id && await get(STORES.clients, finalId)) {
        setError(`Картка ${finalId} вже зайнята`);
        return;
      }
    }
    // Лише поля цієї форми — абонемент, пакет тренера тощо береться зі свіжої
    // копії в базі (db.js: updateClient): поки форма була відкрита, клієнта
    // могли відсканувати на стійці чи продати йому заняття.
    const patch = {
      type,
      name: name.trim(),
      phone: phone.trim(),
      birthday,
      isVeteran,
      medicalNotes: medicalNotes.trim(),
      consentAt: consent ? (c.consentAt || new Date().toISOString()) : '',
      createdAt: c.createdAt || new Date().toISOString()
    };
    let saved;
    try {
      if (isNew) {
        saved = { ...c, ...patch, id: finalId };
        await put(STORES.clients, saved);
      } else if (finalId !== c.id) {
        // Новий номер, перенесення історії й інші зміни форми — однією транзакцією
        saved = await renameClientCard(c.id, finalId, patch);
      } else {
        saved = await updateClient(c.id, () => patch);
      }
    } catch (err) {
      setError(err.message);
      return;
    }
    onDone(saved);
  };

  return (
    <>
      <div className="card-head">
        {onBack ? (
          <button type="button" className="btn" onClick={onBack}>← Назад</button>
        ) : (
          <a href={isNew ? '#clients' : '#clients/' + c.id} className="btn">← Назад</a>
        )}
        <h1>{isNew ? 'Новий клієнт' : 'Редагування: ' + c.name}</h1>
      </div>
      {error && <div className="banner warn-banner">{error}</div>}
      <form className="edit-form" onSubmit={submit}>
        <label className="form-row">Номер картки
          <input type="text" value={id} placeholder="авто" onChange={(e) => setId(e.target.value)} />
        </label>
        <label className="form-row">Тип
          <select value={type} onChange={(e) => setType(e.target.value)}>
            {Object.entries(TYPE_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select>
        </label>
        <label className="form-row">Імʼя та прізвище *
          <input type="text" value={name} required onChange={(e) => setName(e.target.value)} />
        </label>
        <label className="form-row">Телефон
          <input type="tel" value={phone} onChange={(e) => setPhone(e.target.value)} />
        </label>
        <label className="form-row">Дата народження
          <input type="date" value={birthday} onChange={(e) => setBirthday(e.target.value)} />
        </label>
        <label className="form-row check">
          <input type="checkbox" checked={isVeteran} onChange={(e) => setIsVeteran(e.target.checked)} /> Ветеран
        </label>
        <label className="form-row">⚕ Медичні нотатки
          <textarea rows={3} placeholder="Травми, обмеження — напр., «грижа L4–L5, без осьового навантаження»" value={medicalNotes} onChange={(e) => setMedicalNotes(e.target.value)} />
        </label>
        <label className="form-row check">
          <input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} /> Згоду на обробку персональних даних підписано
        </label>
        <button type="submit" className="btn-primary">{isNew ? 'Створити' : 'Зберегти'}</button>
      </form>
    </>
  );
}
