// Екран «Тренери»: реєстр тренерів (список) і картка тренера зі статистикою.
//
// Список (TrainersList): скільки персональних тренувань кожен тренер провів
// за обраний місяць — джерело для розрахунку зарплати. Лічильник рахується
// з логу trainerSessions (subscriptions.js: sellTrainerPackage/creditTrainerPackage),
// куди запис пишеться одразу при оплаті — заняття зараховується тренеру
// одразу після продажу, не при фактичному відвідуванні.
//
// Картка тренера (TrainerCard, маршрут #trainers/:id): розбивка занять по
// клієнтах за той самий період (з ким і скільки) і скасування заняття
// клієнта прямо звідси (subscriptions.js: cancelTrainerSessions) — та сама
// дія, що доступна і з картки клієнта (ClientsScreen.jsx: TrainerBox).

import { useEffect, useState } from 'react';
import { STORES, get, isDeletedClientId } from '../db.js';
import {
  addTrainer, renameTrainer, setTrainerArchived, getTrainerMonthlyStats,
  getTrainers, getTrainerClientBreakdown, cancelTrainerSessions
} from '../subscriptions.js';
import ArmedButton from '../components/ArmedButton.jsx';
import { fmtDateTime } from '../utils.js';

function currentMonth() {
  return new Date().toISOString().slice(0, 7);
}

export default function TrainersScreen({ param }) {
  if (param) return <TrainerCard key={param} id={param} />;
  return <TrainersList key="list" />;
}

function TrainersList() {
  const [month, setMonth] = useState(currentMonth());
  const [stats, setStats] = useState([]);
  const [showArchived, setShowArchived] = useState(false);
  const [newName, setNewName] = useState('');
  const [editingId, setEditingId] = useState(null);
  const [editName, setEditName] = useState('');
  const [error, setError] = useState(null);

  const load = async () => setStats(await getTrainerMonthlyStats(month));

  useEffect(() => { load(); }, [month]); // eslint-disable-line react-hooks/exhaustive-deps

  const visible = stats.filter((t) => showArchived || !t.archivedAt);
  const total = visible.reduce((sum, t) => sum + t.count, 0);

  const submit = async (e) => {
    e.preventDefault();
    setError(null);
    try {
      await addTrainer(newName);
      setNewName('');
      load();
    } catch (err) { setError(err.message); }
  };

  const startEdit = (t) => { setEditingId(t.id); setEditName(t.name); setError(null); };

  const saveEdit = async (t) => {
    setError(null);
    try {
      await renameTrainer(t.id, editName);
      setEditingId(null);
      load();
    } catch (err) { setError(err.message); }
  };

  return (
    <>
      <div className="toolbar">
        <label>Місяць: <input type="month" value={month} onChange={(e) => setMonth(e.target.value)} /></label>
        <span className="spacer" />
        <b>Разом за місяць: {total}</b>
        <label className="check">
          <input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} /> показати архівних
        </label>
      </div>

      <table className="data-table">
        <thead>
          <tr>{['Тренер', 'Тренувань за місяць', ''].map((t) => <th key={t}>{t}</th>)}</tr>
        </thead>
        <tbody>
          {visible.map((t) => editingId === t.id ? (
            <tr key={t.id}>
              <td><input type="text" autoFocus value={editName} onChange={(e) => setEditName(e.target.value)} /></td>
              <td>{t.count}</td>
              <td>
                <button type="button" className="btn-primary" disabled={!editName.trim()} onClick={() => saveEdit(t)}>Зберегти</button>{' '}
                <button type="button" onClick={() => setEditingId(null)}>Скасувати</button>
              </td>
            </tr>
          ) : (
            <tr key={t.id}>
              <td><a href={'#trainers/' + t.id}>{t.name}</a> {t.archivedAt && <span className="badge">архів</span>}</td>
              <td>{t.count}</td>
              <td>
                <button type="button" className="small" onClick={() => startEdit(t)}>✏️ Перейменувати</button>{' '}
                {t.archivedAt ? (
                  <button type="button" className="small" onClick={async () => { await setTrainerArchived(t.id, false); load(); }}>Повернути з архіву</button>
                ) : (
                  <ArmedButton
                    label="В архів"
                    confirmLabel="Точно?"
                    onConfirm={async () => { await setTrainerArchived(t.id, true); load(); }}
                  />
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {!visible.length && <p className="stub">Тренерів ще немає — додайте нижче</p>}

      <div className="box">
        <h3>Додати тренера</h3>
        <form className="inline-form" onSubmit={submit}>
          <input type="text" placeholder="Ім'я тренера" value={newName} onChange={(e) => setNewName(e.target.value)} />
          <button type="submit" className="btn-primary" disabled={!newName.trim()}>Додати</button>
        </form>
        {error && <p className="status-deny">{error}</p>}
      </div>
    </>
  );
}

function TrainerCard({ id }) {
  const [trainer, setTrainer] = useState(undefined); // undefined = завантаження, null = не знайдено
  const [month, setMonth] = useState(currentMonth());
  const [allTime, setAllTime] = useState(false);
  const [rows, setRows] = useState([]);
  const [cancelCounts, setCancelCounts] = useState({});
  const [error, setError] = useState(null);

  const load = async () => {
    const trainers = await getTrainers();
    setTrainer(trainers.find((t) => t.id === id) || null);
    setRows(await getTrainerClientBreakdown(id, allTime ? null : month));
  };

  useEffect(() => { load(); }, [id, month, allTime]); // eslint-disable-line react-hooks/exhaustive-deps

  if (trainer === undefined) return null;
  if (trainer === null) {
    return <p className="stub">Тренера не знайдено. <a href="#trainers">← До списку</a></p>;
  }

  const total = rows.reduce((sum, r) => sum + r.count, 0);

  // Скасування бере N найновіших зарахованих занять клієнта з цим тренером
  // (subscriptions.js: cancelTrainerSessions) незалежно від того, яким саме
  // платежем їх куплено — тому доступне лише в режимі «за весь час»: інакше
  // могло б скасувати заняття з іншого (пізнішого) місяця, ніж показано.
  const cancel = async (row, n) => {
    setError(null);
    try {
      const client = await get(STORES.clients, row.clientId);
      if (!client) throw new Error('Клієнта не знайдено');
      await cancelTrainerSessions(client, n, id);
      setCancelCounts((c) => ({ ...c, [row.clientId]: '1' }));
      load();
    } catch (e) { setError(e.message); }
  };

  return (
    <>
      <div className="card-head">
        <a href="#trainers" className="btn">← Тренери</a>
        <h1>{trainer.name} {trainer.archivedAt && <span className="badge">архів</span>}</h1>
      </div>

      <div className="toolbar">
        <label>Місяць: <input type="month" value={month} disabled={allTime} onChange={(e) => setMonth(e.target.value)} /></label>
        <label className="check">
          <input type="checkbox" checked={allTime} onChange={(e) => setAllTime(e.target.checked)} /> за весь час
        </label>
        <span className="spacer" />
        <b>Разом занять: {total}</b>
      </div>

      {!allTime && (
        <p className="muted">Щоб скасовувати заняття клієнтів з картки тренера, перемкніться на «за весь час».</p>
      )}
      {error && <p className="status-deny">{error}</p>}

      <table className="data-table">
        <thead>
          <tr>{['Клієнт', 'Занять', 'Останнє', allTime ? '' : null].filter((t) => t !== null).map((t) => <th key={t}>{t}</th>)}</tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const n = Math.max(0, Math.round(Number(cancelCounts[r.clientId] ?? '1')) || 0);
            return (
              <tr key={r.clientId}>
                <td>
                  {isDeletedClientId(r.clientId)
                    ? <span className="muted">{r.clientName}</span>
                    : <a href={'#clients/' + r.clientId}>{r.clientName}</a>}
                </td>
                <td>{r.count}</td>
                <td>{fmtDateTime(r.lastDate)}</td>
                {allTime && isDeletedClientId(r.clientId) && (
                  <td className="muted" title="Клієнта видалено — рахунку занять, з якого можна було б списати, більше немає">—</td>
                )}
                {allTime && !isDeletedClientId(r.clientId) && (
                  <td>
                    <input
                      type="number" min={1} max={r.count} style={{ width: 60 }}
                      value={cancelCounts[r.clientId] ?? '1'}
                      onChange={(e) => setCancelCounts((c) => ({ ...c, [r.clientId]: e.target.value }))}
                    />{' '}
                    <button type="button" className="small" disabled={n < 1 || n > r.count} onClick={() => cancel(r, n)}>Скасувати</button>{' '}
                    <ArmedButton
                      label="Скасувати всі"
                      confirmLabel={`Скасувати всі ${r.count} занять з ${r.clientName}?`}
                      onConfirm={() => cancel(r, r.count)}
                    />
                  </td>
                )}
              </tr>
            );
          })}
        </tbody>
      </table>
      {!rows.length && <p className="stub">За цей період занять немає</p>}
    </>
  );
}
