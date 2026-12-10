import assert from 'assert';
import {
    formatLlmAgenda,
    llmAgendaCall,
    llmAgendaRange,
    setLlmAgendaReader,
} from './llmAgenda';

const today = '2026-12-10'; // jeudi

// Plages
assert.deepStrictEqual(llmAgendaRange('get_today', {}, today), {
    from: today,
    to: today,
});
assert.deepStrictEqual(llmAgendaRange('get_week', {}, today), {
    from: '2026-12-07',
    to: '2026-12-13',
});
assert.deepStrictEqual(llmAgendaRange('get_week', {}, '2026-12-13'), {
    from: '2026-12-07',
    to: '2026-12-13',
});
assert.deepStrictEqual(
    llmAgendaRange('get_schedule', { startDate: '2026-12-31' }, today),
    { from: '2026-12-31', to: '2026-12-31' },
);
// filtre par agenda Google, plage invalide ou trop longue → mcp-calendar
assert.strictEqual(
    llmAgendaRange('get_schedule', { calendarIds: ['primary'] }, today),
    null,
);
assert.strictEqual(
    llmAgendaRange(
        'get_schedule',
        { startDate: '2026-12-10', endDate: '2026-12-01' },
        today,
    ),
    null,
);
assert.strictEqual(
    llmAgendaRange(
        'get_schedule',
        { startDate: '2026-01-01', endDate: '2026-12-31' },
        today,
    ),
    null,
);
assert.strictEqual(llmAgendaRange('get_event', {}, today), null);

// Format : jours vides retirés, nom d'origine, avertissement
const item = {
    title: 'Afterwork',
    date: today,
    endDate: null,
    start: '18:30',
    end: '20:00',
    durationMin: 90,
    allDay: false,
    location: null,
    meetLink: null,
    mode: 'unknown',
    sources: ['Outlook pro'],
    role: 'pro',
    originalTitle: 'Professional meeting',
};
const out = formatLlmAgenda(
    today,
    '2026-12-11',
    [
        { date: today, events: [item] },
        { date: '2026-12-11', events: [] },
    ],
    false,
) as {
    days: Array<{ date: string; events: Array<Record<string, unknown>> }>;
    warning?: string;
};
assert.strictEqual(out.days.length, 1);
assert.deepStrictEqual(out.days[0].events[0], {
    title: 'Afterwork',
    start: '18:30',
    end: '20:00',
    duration_min: 90,
    calendar: 'Outlook pro',
    role: 'pro',
    original_title: 'Professional meeting',
});
assert.ok(out.warning);

async function main() {
    // Pas de lecteur / vue pas prête → null (mcp-calendar répond)
    assert.strictEqual(await llmAgendaCall('get_today', {}), null);
    let asked: [string, number] | null = null;
    setLlmAgendaReader(
        async (from, days) => {
            asked = [from, days];
            return { days: [{ date: from, events: [item] }], calendarOk: true };
        },
        () => false,
    );
    assert.strictEqual(await llmAgendaCall('get_today', {}), null);
    setLlmAgendaReader(
        async (from, days) => {
            asked = [from, days];
            return { days: [{ date: from, events: [item] }], calendarOk: true };
        },
        () => true,
    );
    const r = (await llmAgendaCall(
        'get_week',
        {},
        new Date(2026, 11, 10, 9, 0),
    )) as { start: string; end: string; warning?: string };
    assert.deepStrictEqual(asked, ['2026-12-07', 7]);
    assert.strictEqual(r.start, '2026-12-07');
    assert.strictEqual(r.warning, undefined);
    assert.strictEqual(await llmAgendaCall('list_calendars', {}), null);
    console.log('calendarSources/llmAgenda.test OK');
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
