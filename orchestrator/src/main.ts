import './bootstrap'; // load .env + settings.json and patch process.env — must be first
import {
    addKeepSender,
    addSpamSender,
} from './orchestrator/proactive/mail/senderOps';
import { readMigrationReport } from './input/routes/mail';
import { startBackupSchedule } from './orchestrator/dataBackup';
import './env';
import { Orchestrator, buildServerConfigs } from './orchestrator';
import { initProactive } from './orchestrator/proactive';
import { initHueRemotes } from './orchestrator/hueRemotes';
import { InputSource, StdinSource, HttpSource } from './input';
import {
    initAutomations,
    loadAutomations,
    addAutomation,
    deleteAutomation,
    toggleAutomation,
    updateAutomation,
    runAutomation,
    type OutputChannel,
} from './orchestrator/automations';
import { sendNotification, speakText } from './orchestrator/notify';
import { PresenceManager, getHomeCoords } from './orchestrator/presence';
import { markWakeHandled } from './orchestrator/proactive/moments';
import { IrrigationRunner } from './orchestrator/irrigation/runner';
import { WakeupRunner, setWakeupRunner } from './orchestrator/wakeups/runner';
import {
    CalendarRulesSync,
    setCalendarRulesSync,
} from './orchestrator/calendarRules/sync';
import { toolsCallTool } from './input/routes/schedule';
import { buildAgenda } from './input/routes/calendar';
import { getDayPlans } from './orchestrator/schedule/service';
import { listParcels } from './orchestrator/deliveries/tracker';
import {
    createCard,
    deleteCard,
    fetchCard,
    fetchCards,
    updateCard,
} from './orchestrator/techo/cards';
import { completeCard } from './orchestrator/techo/client';
import { readNow } from './orchestrator/now/store';
import { PointService, setPointService } from './orchestrator/point/service';
import {
    createWidgetSummaryProvider,
    readTimersFile,
    setWidgetSummaryProvider,
} from './orchestrator/widgets/provider';
import {
    CalendarSourcesService,
    getCalendarSourcesService,
    setCalendarSourcesService,
} from './orchestrator/calendarSources/service';
import { setCalendarSources } from './orchestrator/calendarSources/registry';
import { setLlmAgendaReader } from './orchestrator/calendarSources/llmAgenda';
import { desiredFor } from './orchestrator/calendarSources/unified';
import {
    setUnifiedWriter,
    UnifiedWriter,
} from './orchestrator/calendarSources/unifiedSync';
import { addDays, localYmd } from './orchestrator/schedule/dayPlan';
import {
    loadPresenceConfig,
    savePresenceConfig,
} from './orchestrator/presenceConfig';
import { createPresenceRulesEngine } from './orchestrator/presenceRules';
import { AgendaSecretary } from './orchestrator/agendaSecretary';
import {
    listScenes,
    createScene,
    updateScene,
    deleteScene,
    runScene,
    toggleFavorite,
} from './orchestrator/scenes';
import Logger, { enableJsonConsole } from './logger';
import {
    listConversations,
    readStoryEntries,
    getIndexEntry,
    getBranches,
    storyFileExists,
} from './orchestrator/storyArchive';
import type { ConversationsHandler } from './input/InputSource';
import { createDashboardProvider } from './orchestrator/dashboard';
import {
    setWatchProvider,
    setSecretaryBriefProvider,
} from './orchestrator/virtualTools';

// JSON console (Vector → ClickHouse côté Koya) : avant tout log, et seulement
// pour ce process — les MCP spawné héritent de l'env mais pas de cet appel,
// donc leur stdout MCP n'est jamais basculé en JSON.
enableJsonConsole({ app: 'yui', service: 'orchestrator' });

// Erreurs non attrapées : une ligne JSON (err.stack dans le champ) puis sortie,
// PM2 relance. Les rejets de promesse non gérés passent aussi par ici (Node ≥ 15).
process.on('uncaughtException', (err) => {
    Logger.error('uncaught exception', err);
    // laisse le temps au transport console de vider avant de quitter
    setTimeout(() => process.exit(1), 100);
});

/** Une source d'agenda sans lecture réussie depuis une heure ne répond plus. */
const AGENDA_LATE_MS = 60 * 60_000;

// Parole hors conversation (automations, proactivité) : voir notify.ts.
const speakViaPipeline = (text: string): Promise<void> =>
    speakText(text).then(() => undefined);

async function main() {
    Logger.info('Starting Yui…');

    const servers = buildServerConfigs();
    const orchestrator = new Orchestrator(servers);
    await orchestrator.init();

    // Sauvegarde quotidienne de data/ (config + credentials + mémoire).
    startBackupSchedule();

    const handler = (
        order: string,
        reset?: boolean,
        outputChannel?: import('./orchestrator/automations').OutputChannel,
        conversationId?: string,
    ) => orchestrator.processOrder(order, reset, outputChannel, conversationId);
    const streamHandler: import('./input/InputSource').StreamHandler = (
        order,
        options,
        reset,
    ) =>
        orchestrator.processOrderStream(
            order,
            options,
            reset,
            options?.outputChannel,
        );
    const statusHandler = () => orchestrator.getStatus();
    const deviceHandler = (toolName: string, args: Record<string, unknown>) =>
        orchestrator.callTool(toolName, args);

    const scenesHandler = {
        list: listScenes,
        trigger: (id: string) =>
            runScene(id, deviceHandler, {
                presenceState: presence.getState(),
                notify: (msg) => sendNotification(msg),
                callToolRaw: (t, a) => orchestrator.callToolRaw(t, a ?? {}),
            }),
        create: createScene,
        update: updateScene,
        remove: deleteScene,
        toggleFavorite,
    };

    const toolsHandler = {
        list: () => orchestrator.getTools(),
        call: (name: string, args: Record<string, unknown>) =>
            orchestrator.callTool(name, args),
        callWithStatus: (name: string, args: Record<string, unknown>) =>
            orchestrator.callToolWithStatus(name, args),
        callRaw: (name: string, args: Record<string, unknown>) =>
            orchestrator.callToolRaw(name, args),
    };

    // Presence manager — detects departure (MAC) and arrival (GPS)
    // Triggers scenes directly — no LLM involved
    const presence = new PresenceManager();
    presence.start();

    const makeSceneRunner = (id: string) =>
        runScene(id, deviceHandler, {
            presenceState: presence.getState(),
            notify: (msg) => sendNotification(msg),
            callToolRaw: (t, a) => orchestrator.callToolRaw(t, a ?? {}),
        });

    const automationsHandler = {
        list: loadAutomations,
        add: addAutomation,
        update: updateAutomation,
        toggle: toggleAutomation,
        remove: deleteAutomation,
        run: (id: string) => runAutomation(id),
    };

    const conversationsHandler: ConversationsHandler = {
        list: (scope) =>
            listConversations(scope).filter((e) => storyFileExists(e.id)),
        get: (id) => ({
            entries: readStoryEntries(id),
            meta: getIndexEntry(id),
            branches: getBranches(id),
        }),
        simulate: (id, body, options) =>
            orchestrator.simulate(id, body, options),
    };

    // Automations: fires cron/delay jobs, dispatches response to the configured channel
    async function dispatchOutput(
        text: string,
        channel: OutputChannel,
    ): Promise<void> {
        if (channel === 'cast') return speakViaPipeline(text);
        if (channel === 'notify') return sendNotification(text);
        // 'none' → silent automation, no output
    }
    initAutomations(handler, dispatchOutput, makeSceneRunner, speakViaPipeline);

    // Proactivité : observe présence/météo/agenda/mail et notifie/agit de sa propre initiative
    const proactive = initProactive({
        complete: (system, user, feature) =>
            orchestrator.complete(system, user, feature ?? 'proactive'),
        notify: (text) => sendNotification(text),
        speak: (text) => speakViaPipeline(text),
        presenceState: () => presence.getState(),
        subscribePresence: (cb) => presence.onChange(cb),
        deviceHandler: (tool, args) => orchestrator.callTool(tool, args ?? {}),
        callToolWithStatus: (tool, args) =>
            orchestrator.callToolWithStatus(tool, args),
        runScene: makeSceneRunner,
    });

    // Le point : un seul pour la voix, le widget et la page.
    const point = new PointService({
        cards: () => fetchCards('all'),
        agenda: async (from, days) => {
            const a = await buildAgenda(
                toolsCallTool(toolsHandler),
                from,
                days,
            );
            const late =
                getCalendarSourcesService()?.lateSources(AGENDA_LATE_MS);
            return {
                events: a.days.flatMap((d) => d.events),
                complete: a.calendarOk,
                late: !!late?.length,
            };
        },
        mails: () => ({
            decisions: proactive.mailJournal.list(Infinity),
            late: proactive.mailLate(),
        }),
        held: () => proactive.heldList(),
        told: (keys) => proactive.markTold(keys),
        contexts: readNow,
        complete: (system, user) =>
            orchestrator.complete(system, user, 'proactive'),
        techo: {
            get: fetchCard,
            create: createCard,
            update: updateCard,
            complete: completeCard,
            remove: deleteCard,
        },
    });
    setPointService(point);
    proactive.setSettled((e) => point.isSettled(e));
    setSecretaryBriefProvider(() => point.text());
    // watch_for (LLM) : une attente posée à la voix.
    setWatchProvider((input) => proactive.watchFor(input));

    // Hue remotes — listen to bridge SSE for button + dial events
    const hueRemotes = await initHueRemotes({
        callTool: (name, args) => orchestrator.callTool(name, args),
        presenceState: () => presence.getState(),
    });

    const presenceRules = createPresenceRulesEngine({
        callTool: (t, a) => orchestrator.callTool(t, a ?? {}),
        context: () => ({
            presenceState: presence.getState(),
            notify: (msg: string) => sendNotification(msg),
            callToolRaw: (t: string, a?: Record<string, unknown>) =>
                orchestrator.callToolRaw(t, a ?? {}),
        }),
        arrivalScene: process.env.PRESENCE_ARRIVAL_SCENE,
        departureScene: process.env.PRESENCE_DEPARTURE_SCENE,
    });
    presence.onEvent((event) => presenceRules.handleEvent(event));

    const buildConfigDto = () => {
        const { lat, lng } = getHomeCoords();
        const c = loadPresenceConfig();
        return { homeLat: lat, homeLng: lng, geofence: c.geofence, mac: c.mac };
    };
    const presenceHandler = {
        getState: () => presence.getState(),
        handleGeofence: (t: string) => presence.handleGeofence(t),
        getConfig: buildConfigDto,
        setConfig: (patch: any) => {
            savePresenceConfig(patch);
            return buildConfigDto();
        },
        listRules: () => presenceRules.list(),
        replaceRules: (rules: any) => presenceRules.replace(rules),
    };

    const agendaSecretary = new AgendaSecretary({
        callTool: (tool, args) => orchestrator.callTool(tool, args ?? {}),
        complete: (system, user) =>
            orchestrator.complete(system, user, 'agenda'),
    });

    const dashboardProvider = createDashboardProvider({
        callTool: (tool, args) => orchestrator.callTool(tool, args ?? {}),
        mailTriage: () => proactive.getTriageSummary(),
        presenceState: () => presence.getState(),
        automations: () => loadAutomations(),
        proactiveLastMessage: () => proactive.getLastMessage(),
        mailQuery: () => proactive.getMailQuery(),
        judgedAgenda: () => agendaSecretary.getAgenda(),
        agendaPending: () => agendaSecretary.isPending(),
        todoProject: process.env.DASHBOARD_TODO_PROJECT ?? 'todos/Personal',
    });

    const sources: InputSource[] = [new StdinSource(), new HttpSource()];
    for (const source of sources) {
        await source.start(
            handler,
            streamHandler,
            statusHandler,
            deviceHandler,
            scenesHandler,
            toolsHandler,
            automationsHandler,
            presenceHandler,
            conversationsHandler,
            {
                reconnect: (name: string) => orchestrator.reconnectServer(name),
                refreshTools: (name: string) => orchestrator.refreshTools(name),
            },
            {
                reload: () => proactive.reload(),
                bricks: () => proactive.getBricks(),
                journal: (limit?: number, before?: number) =>
                    proactive.getJournal(limit, before),
                held: () => proactive.heldList(),
                heldRemove: (key: string) => proactive.heldRemove(key),
                decideHeld: (key, channel) =>
                    proactive.decide({ held: key }, channel),
                decideJournal: (id, channel) =>
                    proactive.decide({ journal: id }, channel),
                connectors: () => proactive.connectorsView(),
                connectorPoll: (id: string) => proactive.pollConnector(id),
                watches: () => proactive.watchesView(),
                watchAdd: (input) => proactive.watchAdd(input),
                watchRemove: (id: string) => proactive.watchRemove(id),
                said: () => proactive.saidList(),
                saidForget: (subject: string) => proactive.saidForget(subject),
                saidForgetAll: () => proactive.saidForgetAll(),
                feedback: (id: string, value: 'up' | 'down') =>
                    proactive.setFeedback(id, value),
                situation: () => proactive.getSituation(),
                mailSendersFile: () => proactive.mailSenders.file(),
                mailSendersReplace: (raw: unknown) =>
                    proactive.mailSenders.replace(raw),
                mailSenderKeep: (input) =>
                    addKeepSender(
                        proactive.mailSenders,
                        proactive.courier,
                        input,
                        Date.now(),
                    ),
                mailSenderSpam: (match: string) =>
                    addSpamSender(
                        proactive.mailSenders,
                        proactive.courier,
                        match,
                        Date.now(),
                    ),
                mailSenderDelete: (id: string) =>
                    proactive.mailSenders.remove(id),
                mailSenderApply: (id: string, max?: number) =>
                    proactive.courier.applySender(id, max),
                mailUnknown: () => proactive.courier.unknown(),
                mailOrders: () => proactive.mailOrders.all(),
                mailOrderAdd: (text: string, days: number) =>
                    proactive.mailOrders.add(
                        { text, days, source: 'user' },
                        Date.now(),
                    ),
                mailOrderDelete: (id: string) =>
                    proactive.mailOrders.remove(id),
                mailDryRun: (query?: string, max?: number) =>
                    proactive.courier.dryRun(query, max),
                mailJournal: (limit?: number, scope?: 'actions') =>
                    proactive.mailJournal
                        .list(200)
                        .filter((d) => scope !== 'actions' || d.notify)
                        .slice(0, limit ?? 50),
                mailStats: (days?: number) => proactive.courier.stats(days),
                mailScan: () => proactive.courier.scan(),
                mailMigration: () => readMigrationReport(),
                ingest: (events) => proactive.ingestAll(events),
                brief: async () => ({ text: await point.text() }),
                briefPreview: (scope?: string) =>
                    proactive.briefPreview(
                        scope as 'since-last' | 'today' | 'pending' | undefined,
                    ),
            },
            () => dashboardProvider(),
        );
    }

    // Réveils : montée de lumière + point du matin (le serveur ne sonne jamais)
    const wakeups = new WakeupRunner({
        callTool: (t, a) => orchestrator.callTool(t, a ?? {}),
        notify: sendNotification,
        speak: (t, d) => speakText(t, { device: d }),
        presence: () => presence.getState(),
        onWakeHandled: (t) => markWakeHandled(t),
    });
    wakeups.start();
    setWakeupRunner(wakeups);
    point.start((date) => wakeups.todayWake(date));

    // Arrosage : programmes de la page Arrosage, l'un après l'autre
    const irrigation = new IrrigationRunner({
        callTool: (t, a) => orchestrator.callToolWithStatus(t, a ?? {}),
        notify: sendNotification,
    });
    irrigation.start();

    // Règles d'agenda : matérialisées dans Google Calendar (démarrage, 04:00, à chaque modif)
    const calendarRules = new CalendarRulesSync({
        callTool: toolsCallTool(toolsHandler),
    });
    calendarRules.start();
    setCalendarRulesSync(calendarRules);

    // Agenda unifié : sources Google (5 min) + ICS (15 min), renommage, fusion
    const calendarSources = new CalendarSourcesService({
        callTool: toolsCallTool(toolsHandler),
    });
    calendarSources.start();
    setCalendarSources(calendarSources);
    setCalendarSourcesService(calendarSources);
    // Outils agenda du LLM servis depuis la vue unifiée dès qu'elle est prête.
    setLlmAgendaReader(
        (from, days) => buildAgenda(toolsCallTool(toolsHandler), from, days),
        () => calendarSources.ready(),
    );

    // « Unifié » : recopie de la vue dans Google (prod seulement, unified.enabled)
    const unifiedWriter = new UnifiedWriter({
        callTool: toolsCallTool(toolsHandler),
        config: () => calendarSources.config().unified,
        desired: () => {
            const today = localYmd(new Date());
            return {
                events: desiredFor(
                    calendarSources.unifiedEvents(today, addDays(today, 92)),
                    calendarSources.config().sources,
                ),
                frozen: calendarSources.frozenSources(),
            };
        },
    });
    calendarSources.onChange(() => unifiedWriter.request());
    unifiedWriter.start();
    setUnifiedWriter(unifiedWriter);

    // Widgets Android : GET /widgets/summary (lecture seule, sections indépendantes)
    setWidgetSummaryProvider(
        createWidgetSummaryProvider({
            callTool: (t, a) => orchestrator.callTool(t, a ?? {}),
            presenceState: () => presence.getState(),
            dayPlans: async (from, days) =>
                (await getDayPlans(toolsCallTool(toolsHandler), from, days))
                    .plans,
            agenda: async (from, days) => {
                const a = await buildAgenda(
                    toolsCallTool(toolsHandler),
                    from,
                    days,
                );
                // Agenda illisible et rien d'un instantané → section vide, pas « rien ».
                return a.calendarOk || a.days.some((d) => d.events.length)
                    ? a.days
                    : null;
            },
            wakeups: () =>
                wakeups.next().map((o) => ({
                    at: o.at,
                    name: o.wakeup.name,
                    source: o.source,
                    room: o.wakeup.lights?.room ?? null,
                    rampMin: o.wakeup.lights?.rampMin ?? null,
                    brief: !!o.wakeup.brief,
                })),
            timers: readTimersFile,
            parcels: () => listParcels(),
            mailTriage: () => proactive.getTriageSummary(),
            heldCount: () => proactive.heldList().length,
            tasks: async () => {
                const r = await fetchCards('open');
                if (!r.ok) throw new Error(r.message);
                return r.value;
            },
            point: () => point.view(),
        }),
    );

    const shutdown = async (signal: string) => {
        Logger.info(`Received ${signal}, shutting down…`);
        irrigation.stop(); // d'abord : aucun départ pendant l'arrêt
        presence.stop();
        presenceRules.stop();
        wakeups.stop();
        point.stop();
        calendarRules.stop();
        calendarSources.stop();
        unifiedWriter.stop();
        proactive.stop();
        hueRemotes.stop();
        for (const source of sources) {
            await source.stop();
        }
        await orchestrator.shutdown();
        process.exit(0);
    };

    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((error) => {
    Logger.error('fatal error at startup', error);
    // laisse le transport console vider avant de quitter
    setTimeout(() => process.exit(1), 100);
});
