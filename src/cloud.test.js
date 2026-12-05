// Тест форматування Telegram-звіту закриття зміни (формат живе тут, а не в
// проксі-скрипті — той самий принцип, що в cloud.js сестринського проєкту).

import { describe, it, expect } from 'vitest';
import { formatShiftCloseReport } from './cloud.js';

const openedAt = new Date(2026, 7, 12, 9, 5).getTime();
const closedAt = new Date(2026, 7, 12, 21, 30).getTime();

const closedShift = {
  staff: 'Оксана',
  openedAt,
  closedAt,
  closedBy: 'staff',
  visitCount: 12,
  plainVisitCount: 10,
  subscriptionSaleCount: 2,
  subscriptionSaleTotal: 1600,
  paymentCount: 3,
  cashTotal: 650,
  cardTotal: 300,
  total: 950
};

describe('formatShiftCloseReport', () => {
  it('починається з чіткої мітки клубу, відокремленої від решти звіту', () => {
    const text = formatShiftCloseReport(closedShift);
    expect(text.startsWith('🏋️ <b>ГЕРКУЛЕС КЛУБ</b>\n')).toBe(true);
  });

  it('явне закриття — без позначки "автоматично", ✅', () => {
    const text = formatShiftCloseReport(closedShift);
    expect(text).toContain('✅');
    expect(text).not.toContain('автоматично');
    expect(text).toContain('👤 Оксана');
    expect(text).toContain('🚪 Візитів за вже купленим абонементом: 10');
    expect(text).toContain('🛒 Продано абонементів: 2');
    expect(text).toContain('950');
    expect(text).toContain('650');
    expect(text).toContain('300');
  });

  it('автозакриття системою — 🔴 і позначка "автоматично"', () => {
    const text = formatShiftCloseReport({ ...closedShift, closedBy: 'system' });
    expect(text).toContain('🔴');
    expect(text).toContain('автоматично системою');
  });

  it('персональні тренування по тренерах — імʼя і кількість з відмінюванням', () => {
    const text = formatShiftCloseReport({
      ...closedShift,
      trainerSessions: [{ name: 'Зоряна', sessions: 1 }, { name: 'Маргарита', sessions: 2 }, { name: 'Олег', sessions: 5 }]
    });
    expect(text).toContain('🤝 Персональні тренування: Зоряна 1 тренування, Маргарита 2 тренування, Олег 5 тренувань');
  });

  it('виправлення оплат з минулих змін — окремий рядок, лише якщо були', () => {
    expect(formatShiftCloseReport(closedShift)).not.toContain('минулих змін');
    const text = formatShiftCloseReport({
      ...closedShift, correctionCount: 1, correctionTotal: -800, correctionCash: -800, correctionCard: 0
    });
    expect(text).toContain('↩️ Виправлення оплат з минулих змін: 1 на суму -800');
  });

  it('виправлений звіт закритої зміни — позначка з датою зміни', () => {
    expect(formatShiftCloseReport(closedShift)).not.toContain('Виправлений');
    const text = formatShiftCloseReport({ ...closedShift, editedAt: closedAt + 86400000 });
    expect(text).toContain('✏️ <b>Виправлений звіт</b> зміни від 12.08.2026 — змінено спосіб оплати');
    expect(text.startsWith('🏋️ <b>ГЕРКУЛЕС КЛУБ</b>\n✏️')).toBe(true);
  });

  it('без тренувань (і в старих записах змін) — рядка немає', () => {
    expect(formatShiftCloseReport(closedShift)).not.toContain('Персональні тренування');
    expect(formatShiftCloseReport({ ...closedShift, trainerSessions: [] })).not.toContain('Персональні тренування');
  });

  it('екранує HTML-спецсимволи в імені співробітника', () => {
    const text = formatShiftCloseReport({ ...closedShift, staff: '<b>Хакер</b>&' });
    expect(text).not.toContain('<b>Хакер</b>');
    expect(text).toContain('&lt;b&gt;Хакер&lt;/b&gt;&amp;');
  });
});
