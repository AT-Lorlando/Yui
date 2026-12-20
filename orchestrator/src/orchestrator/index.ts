import { AsyncLocalStorage } from 'async_hooks';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import {
    StdioClientTransport,
    getDefaultEnvironment,
} from '@modelcontextprotocol/sdk/client/stdio.js';
import OpenAI from 'openai';
import { env } from '../env';
import Logger from '../logger';
import { Story } from './story';
import { buildSystemPrompt } from './systemPrompt';
import { StreamOptions } from '../input/InputSource';
import { buildMemoryContext } from './memory';
import {
    buildStorySummariesContext,
    indexMissingStories,
    finalizeStory,
    readStoryEntries,
    upsertIndexEntry,
} from './storyArchive';
import { ConversationManager, ConversationState } from './conversations';
import { resolveGroups, filterToolsForOrder } from './serverGroups';
import { LLM_AGENDA_TOOLS, llmAgendaCall } from './calendarSources/llmAgenda';
import {
    getVirtualTools,
    handleVirtualTool,
    ToolCallResult,
} from './virtualTools';
import {
    runScene,
    runVirtualAction,
    isVirtualSceneTool,
    bumpSceneRun,
} from './scenes';
import { sendNotification } from './notify';
import { animationManager, shouldCancel } from './animation/animationManager';
import type { McpServerConfig, CollectedTool } from './types';
import {
    formatLights,
    formatDoors,
    formatPlayback,
    formatTv,
    formatCovers,
    buildDeviceStateSnapshot,
} from './deviceState';

export type { McpServerConfig, CollectedTool };
export { buildServerConfigs } from './serverConfigs';
import { buildServerConfigs } from './serverConfigs';
import { toolAudience, isLlmVisible } from './toolAudience';
import { logActivity } from './activityLog';
import { resolveLlm } from './llmRouter';
import { completeFor, llmFor } from './llm/client';
import type { LlmFeature } from './llm/config';
import {
    capToolResult,
    contextBudgetChars,
    fitMessagesToBudget,
} from './contextBudget';

/** Max messages kept in the rolling conversation buffer (user + assistant pairs). */
const HISTORY_MAX = 10;

/**
 * Streaming du tour final : nombre de caractères retenus avant d'émettre.
 * Un préambule pré-tool-call dépasse rarement ce seuil sans que les tool
 * calls n'aient commencé ; au-delà, on considère la réponse comme finale et
 * les tokens partent au TTS au fil de l'eau.
 */
import { StreamCleaner, stripMarkdownForTts } from './streamClean';

const STREAM_HOLD_CHARS = 48;

export class Orchestrator {
    private clients: Map<string, Client> = new Map();
    private collectedTools: CollectedTool[] = [];
    private servers: McpServerConfig[];
    private conversations: ConversationManager;
    private closing = false;
    private respawnMs = 5000;

    /** Snapshot near-live de l'état des appareils, rafraîchi en fond. */
    private deviceStateSnapshot: string = '';
    private deviceStateTimer?: NodeJS.Timeout;

    constructor(servers: McpServerConfig[]) {
        this.servers = servers;
        this.conversations = new ConversationManager({
            saveStories: env.SAVE_STORIES,
            onFinalize: (state: ConversationState) => {
                finalizeStory(state.story.id, state.story.entries).catch((e) =>
                    Logger.warn(`finalizeStory failed: ${e}`),
                );
            },
        });
    }

    async init(): Promise<void> {
        {
            const chat = llmFor('chat');
            Logger.info(
                `LLM: ${chat.profile} model=${chat.model} baseURL=${chat.provider.baseUrl} (réglages : data/config/llm.json)`,
            );
        }
        Logger.info('Connecting to MCP servers…');
        for (const serverConfig of this.servers) {
            try {
                await this.connectServer(serverConfig);
            } catch (error) {
                Logger.error(
                    `Failed to connect to MCP server "${serverConfig.name}": ${error}`,
                );
                if (serverConfig.keepAlive) void this.respawn(serverConfig);
            }
        }
        Logger.info(
            `Connected to ${this.clients.size} MCP server(s). ` +
                `Total tools available: ${this.collectedTools.length}`,
        );

        await this.refreshDeviceState();
        const refreshMs = Number(process.env.DEVICE_STATE_REFRESH_MS ?? 30000);
        this.deviceStateTimer = setInterval(() => {
            this.refreshDeviceState().catch((e) =>
                Logger.warn(`device state refresh failed: ${e}`),
            );
        }, refreshMs);
        this.deviceStateTimer.unref?.();

        // Index any stories written to disk but not yet summarized
        // (happens when the process is killed without a clean shutdown).
        if (env.SAVE_STORIES) {
            indexMissingStories().catch((e) =>
                Logger.warn(`Background story indexing failed: ${e}`),
            );
        }
    }

    /** Appelle un outil MCP avec un timeout court ; renvoie null en cas d'échec/timeout. */
    private async callToolTimed(
        name: string,
        ms = 1500,
    ): Promise<unknown | null> {
        try {
            return await Promise.race([
                this.callTool(name),
                new Promise<never>((_, reject) =>
                    setTimeout(() => reject(new Error('timeout')), ms),
                ),
            ]);
        } catch (e) {
            Logger.debug(`deviceState: ${name} indisponible — ${e}`);
            return null;
        }
    }

    /** Interroge l'état réel des appareils (en parallèle) et met à jour le snapshot. */
    private async refreshDeviceState(): Promise<void> {
        const [lights, doors, playback, covers] = await Promise.all([
            this.callToolTimed('list_lights'),
            this.callToolTimed('list_doors'),
            this.callToolTimed('get_playback_state'),
            this.callToolTimed('list_covers'),
        ]);

        this.deviceStateSnapshot = buildDeviceStateSnapshot([
            formatLights(lights),
            formatDoors(doors),
            formatPlayback(playback),
            formatTv(null),
            formatCovers(covers),
        ]);

        if (this.deviceStateSnapshot) {
            Logger.debug(`Device state:\n${this.deviceStateSnapshot}`);
        }
    }

    private async connectServer(config: McpServerConfig): Promise<void> {
        const transport = new StdioClientTransport({
            command: config.command,
            args: config.args,
            // Inject integrations.json overrides; they win over the package's
            // own dotenv load (dotenv never overrides an already-set var).
            env: {
                ...(config.env
                    ? {
                          ...(process.env as Record<string, string>),
                          ...config.env,
                      }
                    : getDefaultEnvironment()),
                // Logs JSON sur stderr côté MCP (voir packages/shared/src/logger.ts).
                YUI_MCP_SERVER: config.name,
            },
        });

        const client = new Client(
            { name: 'yui-orchestrator', version: '1.0.0' },
            { capabilities: {} },
        );

        await client.connect(transport);
        this.clients.set(config.name, client);
        if (config.keepAlive)
            client.onclose = () => {
                // Fermé par nous (reconnexion, arrêt) : il n'est plus enregistré.
                if (this.closing || this.clients.get(config.name) !== client)
                    return;
                Logger.error(`MCP server "${config.name}" died, respawning`);
                this.forgetServer(config.name);
                void this.respawn(config);
            };

        await this.registerTools(config.name, client);
    }

    private async registerTools(name: string, client: Client): Promise<void> {
        const { tools } = await client.listTools();
        this.collectedTools = this.collectedTools.filter(
            (ct) => ct.serverName !== name,
        );
        for (const tool of tools) {
            this.collectedTools.push({
                serverName: name,
                client,
                tool: {
                    name: tool.name,
                    description: tool.description ?? '',
                    inputSchema: tool.inputSchema as Record<string, unknown>,
                },
            });
            Logger.debug(
                `Registered tool "${tool.name}" from server "${name}"`,
            );
        }

        Logger.info(`Connected to "${name}" — ${tools.length} tool(s) loaded`);
    }

    /** Relit les outils d'un serveur en marche (leurs descriptions peuvent changer). */
    async refreshTools(name: string): Promise<void> {
        const client = this.clients.get(name);
        if (client) await this.registerTools(name, client);
    }

    private forgetServer(name: string): void {
        this.clients.delete(name);
        this.collectedTools = this.collectedTools.filter(
            (ct) => ct.serverName !== name,
        );
    }

    private async respawn(config: McpServerConfig): Promise<void> {
        for (let i = 0; ; i++) {
            await new Promise((r) =>
                setTimeout(r, Math.min(this.respawnMs * 2 ** i, 60_000)),
            );
            if (this.closing || this.clients.has(config.name)) return;
            const fresh = buildServerConfigs().find(
                (s) => s.name === config.name,
            );
            try {
                return await this.connectServer(fresh ?? config);
            } catch (e) {
                Logger.error(`Respawn of "${config.name}" failed: ${e}`);
                const half = this.clients.get(config.name);
                this.forgetServer(config.name);
                await half?.close().catch(() => undefined);
            }
        }
    }

    /**
     * Tear down a single MCP server and respawn it with fresh config (picks up
     * data/integrations.json edits). Used by PUT /integrations — avoids a full
     * orchestrator restart. Unknown server name → no-op (returns false).
     */
    async reconnectServer(name: string): Promise<boolean> {
        const fresh = buildServerConfigs().find((s) => s.name === name);
        if (!fresh) return false;

        // Oublié avant d'être fermé : sa fermeture n'est pas une panne.
        const existing = this.clients.get(name);
        this.forgetServer(name);
        if (existing) {
            try {
                await existing.close();
            } catch (e) {
                Logger.warn(`reconnectServer: close "${name}" failed — ${e}`);
            }
        }
        // Keep the in-memory server list in sync for future reconnects.
        this.servers = this.servers.map((s) => (s.name === name ? fresh : s));

        await this.connectServer(fresh);
        return true;
    }

    // ── MCP tool execution ───────────────────────────────────────────────────

    /** get_today / get_week / get_schedule depuis la vue unifiée quand elle est
     *  prête (Outlook, noms affichés, trains regroupés) ; null → MCP. */
    private async agendaToolResult(
        toolCall: OpenAI.Chat.ChatCompletionMessageToolCall,
    ): Promise<ToolCallResult | null> {
        const name = toolCall.function.name;
        if (!LLM_AGENDA_TOOLS.has(name)) return null;
        try {
            const args = JSON.parse(toolCall.function.arguments || '{}');
            const res = await llmAgendaCall(name, args ?? {});
            if (!res) return null;
            Logger.info(`Calling tool: ${name} (vue unifiée)`);
            return { id: toolCall.id, content: JSON.stringify(res) };
        } catch (e) {
            Logger.warn(
                `[agenda] ${name} depuis la vue unifiée : ${
                    (e as Error).message
                } — repli mcp-calendar`,
            );
            return null;
        }
    }

    private async executeToolCall(
        toolCall: OpenAI.Chat.ChatCompletionMessageToolCall,
    ): Promise<ToolCallResult> {
        const toolName = toolCall.function.name;
        const toolArgs = JSON.parse(toolCall.function.arguments || '{}');

        Logger.info(`Calling tool: ${toolName}(${JSON.stringify(toolArgs)})`);

        const collectedTool = this.collectedTools.find(
            (ct) => ct.tool.name === toolName,
        );

        if (!collectedTool) {
            const content = `Error: Tool "${toolName}" not found`;
            Logger.error(content);
            return { id: toolCall.id, content };
        }

        try {
            const result = await collectedTool.client.callTool({
                name: toolName,
                arguments: toolArgs,
            });

            const textContent = (
                result.content as { type: string; text: string }[]
            )
                .filter((c) => c.type === 'text')
                .map((c) => c.text)
                .join('\n');

            const content = textContent || 'Done.';

            if (result.isError) {
                Logger.warn(`Tool ${toolName} returned an error: ${content}`);
            } else {
                const preview =
                    content.length > 300
                        ? content.slice(0, 300) + '…'
                        : content;
                Logger.info(`Tool result [${toolName}]: ${preview}`);
            }

            return { id: toolCall.id, content };
        } catch (error) {
            const content = `Error executing tool "${toolName}": ${
                error instanceof Error ? error.message : String(error)
            }`;
            Logger.error(content);
            return { id: toolCall.id, content };
        }
    }

    // ── Helpers ──────────────────────────────────────────────────────────────

    /** Fait tenir la requête dans la fenêtre du modèle (contextBudget.ts) et le journalise. */
    private fitContext(
        messages: OpenAI.Chat.ChatCompletionMessageParam[],
        baseChars: number,
        protectedFrom: number,
        contextTokens: number,
    ): void {
        const fit = fitMessagesToBudget(messages, {
            baseChars,
            protectedFrom,
            budgetChars: contextBudgetChars(contextTokens),
        });
        if (fit.actions.length) {
            Logger.warn(
                `[context] requête ${fit.before} → ${
                    fit.after
                } caractères : ${fit.actions.join(', ')}`,
            );
        }
    }

    private buildContext(order: string): {
        tools: OpenAI.Chat.ChatCompletionTool[];
        activeGroups: string[];
    } {
        const groups = resolveGroups(order);
        const activeGroups = groups.map((g) => g.name);
        const tools = [
            ...getVirtualTools(),
            ...filterToolsForOrder(order, this.collectedTools, groups)
                .filter((ct) => isLlmVisible(ct.tool.inputSchema))
                .map((ct) => ({
                    type: 'function' as const,
                    function: {
                        name: ct.tool.name,
                        description: ct.tool.description,
                        parameters: ct.tool.inputSchema as Record<
                            string,
                            unknown
                        >,
                    },
                })),
        ];
        return { tools, activeGroups };
    }

    private async runToolCalls(
        toolCalls: OpenAI.Chat.ChatCompletionMessageToolCall[],
        story: Story | null,
        messages: OpenAI.Chat.ChatCompletionMessageParam[],
        outputChannel: import('./automations').OutputChannel = 'cast',
    ): Promise<void> {
        const sceneRunner = (id: string) =>
            runScene(id, (tool, args) => this.callTool(tool, args), {
                notify: (msg) => sendNotification(msg),
                callToolRaw: (tool, args) => this.callToolRaw(tool, args),
            });

        const toolResults = await Promise.all(
            toolCalls.map(async (toolCall) => {
                const agendaResult = await this.agendaToolResult(toolCall);
                const virtualResult =
                    agendaResult ??
                    (await handleVirtualTool(
                        toolCall,
                        sceneRunner,
                        outputChannel,
                        (tool, args) => this.callTool(tool, args),
                    ));
                const result =
                    virtualResult ?? (await this.executeToolCall(toolCall));
                const args = JSON.parse(
                    toolCall.function.arguments || '{}',
                ) as Record<string, unknown>;
                return { toolName: toolCall.function.name, result, args };
            }),
        );
        for (const { toolName, result, args } of toolResults) {
            // Garde-fou : un résultat trop gros (list_tasks Yoji = 440 Ko)
            // faisait déborder la fenêtre du modèle (contextBudget.ts).
            const content = capToolResult(result.content);
            if (content !== result.content) {
                Logger.warn(
                    `[context] ${toolName}: résultat plafonné ${result.content.length} → ${content.length} caractères`,
                );
            }
            story?.add({
                role: 'tool',
                content,
                toolCallId: result.id,
                toolName,
                toolArgs: args,
            });
            messages.push({
                role: 'tool',
                tool_call_id: result.id,
                content,
            });
        }
    }

    private buildSystemPrompt(activeGroups: string[] = []): string {
        const memCtx = buildMemoryContext();
        return buildSystemPrompt({
            alwaysMemory: memCtx.alwaysMemory,
            onDemandNamespaces: memCtx.onDemandNamespaces,
            storySummaries: buildStorySummariesContext(),
            deviceState: this.deviceStateSnapshot || undefined,
            activeGroups,
        });
    }

    // ── Main entry point ─────────────────────────────────────────────────────

    /**
     * Appel LLM borné, sans tools — pour la formulation proactive et les digests.
     * Garantit que le chemin proactif ne peut ni agir ni halluciner une action.
     */
    async complete(
        system: string,
        user: string,
        feature: LlmFeature = 'proactive',
    ): Promise<string> {
        // Reformulations proactives, corrélation colis… : pas besoin de
        // raisonner, besoin d'être rapide (coupé si le fournisseur le permet).
        return completeFor(feature, system, user);
    }

    async processOrder(
        order: string,
        reset?: boolean,
        outputChannel: import('./automations').OutputChannel = 'cast',
        conversationId?: string,
    ): Promise<string> {
        const state = conversationId
            ? this.conversations.getOrCreateApp(conversationId)
            : this.conversations.getOrCreateVoice(reset === true);
        const story = state.story;

        Logger.info(`Processing order (${order.length} chars)`);

        const { tools: allTools, activeGroups } = this.buildContext(order);
        const systemPrompt = this.buildSystemPrompt(activeGroups);

        story.add({
            role: 'system',
            content: systemPrompt,
            tools: allTools.map((t) => t.function.name),
        });
        story.add({ role: 'user', content: order });

        const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [
            { role: 'system', content: systemPrompt },
            ...state.history,
            { role: 'user', content: order },
        ];

        const MAX_TURNS = 10;
        let finalResponse = '';

        const llm = await resolveLlm(order);
        const toolsChars = JSON.stringify(allTools).length;
        for (let turn = 0; turn < MAX_TURNS; turn++) {
            Logger.debug(
                `LLM turn ${turn + 1}/${MAX_TURNS} (${llm.profile}:${
                    llm.model
                })`,
            );
            this.fitContext(
                messages,
                systemPrompt.length + toolsChars,
                1 + state.history.length,
                llm.contextTokens,
            );

            const response = await llm.client.chat.completions.create({
                model: llm.model,
                messages,
                tools: allTools.length > 0 ? allTools : undefined,
                tool_choice: allTools.length > 0 ? 'auto' : undefined,
                temperature: 0,
                ...llm.extraBody,
            } as OpenAI.Chat.ChatCompletionCreateParamsNonStreaming);

            const choice = response.choices[0];
            const assistantMessage = choice.message;
            messages.push(assistantMessage);

            if (
                choice.finish_reason === 'stop' ||
                !assistantMessage.tool_calls
            ) {
                finalResponse = stripMarkdownForTts(
                    assistantMessage.content ?? '',
                );
                story.add({ role: 'assistant', content: finalResponse });
                break;
            }

            await this.runToolCalls(
                assistantMessage.tool_calls,
                story,
                messages,
                outputChannel,
            );
        }

        if (!finalResponse) finalResponse = 'Tâche effectuée.';

        const preview =
            finalResponse.length > 300
                ? finalResponse.slice(0, 300) + '…'
                : finalResponse;
        Logger.info(`[Response] ${preview}`);

        this.pushExchange(state, order, finalResponse);
        if (env.SAVE_STORIES) story.flush();
        this.conversations.touch(state.id);
        return finalResponse;
    }

    /**
     * Streaming variant of processOrder. Tool-call rounds are still blocking
     * (we must receive the full tool call before executing it), but the final
     * text response is yielded token-by-token as the LLM generates it, so the
     * caller can start TTS on the first sentence before the full response is
     * ready.
     */
    async *processOrderStream(
        order: string,
        options?: StreamOptions,
        reset?: boolean,
        outputChannel: import('./automations').OutputChannel = 'cast',
    ): AsyncGenerator<
        | string
        | { tool: string; args?: Record<string, unknown> }
        | { thinking: string },
        void,
        unknown
    > {
        const state = options?.conversationId
            ? this.conversations.getOrCreateApp(options.conversationId)
            : options?.appConversation
            ? this.conversations.getOrCreateApp()
            : this.conversations.getOrCreateVoice(reset === true);
        options?.onConversationId?.(state.id);
        const story = state.story;

        Logger.info(`Processing order (stream, ${order.length} chars)`);
        const t0 = Date.now();
        const timing: string[] = [];

        // Build filter context: current order + all previous user messages in the
        // session so follow-up phrases like "laisse tomber" or "annule" still have
        // access to the same tools as the earlier exchange they refer to.
        const sessionContext = story.entries
            .filter((e) => e.role === 'user')
            .map((e) => e.content)
            .join(' ');
        const filterInput = sessionContext
            ? `${sessionContext} ${order}`
            : order;

        const { tools: allTools, activeGroups } =
            this.buildContext(filterInput);
        const systemPrompt = this.buildSystemPrompt(activeGroups);

        story.add({
            role: 'system',
            content: systemPrompt,
            tools: allTools.map((t) => t.function.name),
        });
        story.add({ role: 'user', content: order });

        const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [
            { role: 'system', content: systemPrompt },
            ...state.history,
            { role: 'user', content: order },
        ];

        const MAX_TURNS = 10;
        let finalResponse = '';

        const llm = await resolveLlm(order);
        timing.push(`route=${Date.now() - t0}ms`);
        logActivity(
            'order',
            order.length > 80 ? order.slice(0, 80) + '…' : order,
            `LLM ${llm.profile}${llm.category ? ` (${llm.category})` : ''}`,
        );
        const toolsChars = JSON.stringify(allTools).length;
        for (let turn = 0; turn < MAX_TURNS; turn++) {
            Logger.debug(
                `LLM turn ${turn + 1}/${MAX_TURNS} (stream, ${llm.profile}:${
                    llm.model
                })`,
            );
            const tTurn = Date.now();
            this.fitContext(
                messages,
                systemPrompt.length + toolsChars,
                1 + state.history.length,
                llm.contextTokens,
            );

            const stream = await llm.client.chat.completions.create({
                model: llm.model,
                messages,
                tools: allTools.length > 0 ? allTools : undefined,
                tool_choice: allTools.length > 0 ? 'auto' : undefined,
                temperature: 0,
                stream: true,
                ...(options?.maxTokens
                    ? { max_tokens: options.maxTokens }
                    : {}),
                ...llm.extraBody,
            } as OpenAI.Chat.ChatCompletionCreateParamsStreaming);

            // Accumulate the response from streaming chunks. Un LLM qui va
            // appeler des outils peut émettre un préambule texte avant ses
            // tool calls (Kimi K2 / DeepSeek) — ce texte ne doit pas partir
            // au TTS. Mais bufferiser TOUT le tour final tuait le
            // sentence-pipelining (le TTS ne démarrait qu'à la toute fin).
            // Compromis : on retient les STREAM_HOLD_CHARS premiers
            // caractères ; passé ce seuil sans le moindre tool call, c'est
            // une vraie réponse → les tokens partent au fil de l'eau.
            let contentAcc = '';
            // Nettoyage markdown appliqué sur le préfixe stable seulement
            // (streamClean.ts) : plus de caractères perdus sur « 1. … ».
            const cleaner = new StreamCleaner();
            const toolCallsAcc = new Map<
                number,
                { id: string; name: string; arguments: string }
            >();

            for await (const chunk of stream) {
                const delta = chunk.choices[0]?.delta;

                // Raisonnement (llama-server / DeepSeek : `reasoning_content`) :
                // jamais parlé ni mémorisé, mais montré en direct à l'app
                // (mode appel, bulle du chat) pour voir ce que Yui fait.
                const reasoning = (delta as any)?.reasoning_content;
                if (typeof reasoning === 'string' && reasoning) {
                    yield { thinking: reasoning };
                }

                if (delta?.content) {
                    contentAcc += delta.content;
                    if (
                        toolCallsAcc.size === 0 &&
                        turn < MAX_TURNS &&
                        contentAcc.length >= STREAM_HOLD_CHARS
                    ) {
                        const out = cleaner.push(contentAcc);
                        if (out) yield out;
                    }
                }

                if (delta?.tool_calls) {
                    for (const tc of delta.tool_calls) {
                        if (!toolCallsAcc.has(tc.index)) {
                            toolCallsAcc.set(tc.index, {
                                id: tc.id ?? '',
                                name: tc.function?.name ?? '',
                                arguments: '',
                            });
                        }
                        const acc = toolCallsAcc.get(tc.index)!;
                        if (tc.id && !acc.id) acc.id = tc.id;
                        if (tc.function?.name && !acc.name)
                            acc.name = tc.function.name;
                        if (tc.function?.arguments)
                            acc.arguments += tc.function.arguments;
                    }
                }
            }

            if (toolCallsAcc.size > 0) {
                // Tool call round — reconstruct full tool calls and execute them.
                // Any content the LLM emitted alongside tool calls is discarded
                // (it's reasoning/preamble text, not the final spoken response).
                const toolCalls: OpenAI.Chat.ChatCompletionMessageToolCall[] =
                    Array.from(toolCallsAcc.values()).map((tc) => ({
                        id: tc.id,
                        type: 'function' as const,
                        function: { name: tc.name, arguments: tc.arguments },
                    }));

                messages.push({
                    role: 'assistant',
                    content: null, // discard any tool-round preamble text
                    tool_calls: toolCalls,
                });

                // Rend l'assistante moins boîte noire : le client voit chaque
                // outil au moment où il part (chips dans le chat de l'app).
                for (const tc of toolCalls) {
                    let parsedArgs: Record<string, unknown> | undefined;
                    try {
                        parsedArgs = JSON.parse(tc.function.arguments || '{}');
                    } catch {
                        parsedArgs = undefined;
                    }
                    yield { tool: tc.function.name, args: parsedArgs };
                }

                timing.push(
                    `turn${turn + 1}=${Date.now() - tTurn}ms(${
                        toolCalls.length
                    } outil(s))`,
                );
                const tTools = Date.now();
                await this.runToolCalls(
                    toolCalls,
                    story,
                    messages,
                    outputChannel,
                );
                timing.push(`tools=${Date.now() - tTools}ms`);
            } else {
                // Final text response — émettre le reliquat non streamé.
                finalResponse = stripMarkdownForTts(contentAcc);
                const rest = cleaner.finish(contentAcc);
                if (rest) yield rest;
                timing.push(`turn${turn + 1}=${Date.now() - tTurn}ms(final)`);
                story.add({ role: 'assistant', content: finalResponse });
                break;
            }
        }
        Logger.info(
            `[timing] "${order.slice(0, 40)}" → ${timing.join(' ')} total=${
                Date.now() - t0
            }ms`,
        );

        if (!finalResponse) {
            finalResponse = 'Tâche effectuée.';
            yield finalResponse;
        }

        const preview =
            finalResponse.length > 300
                ? finalResponse.slice(0, 300) + '…'
                : finalResponse;
        Logger.info(`[Response] ${preview}`);

        this.pushExchange(state, order, finalResponse);

        // Flush to disk after every exchange — session stays open for continuation.
        // The story is finalized (summarized) on idle-finalize or shutdown.
        if (env.SAVE_STORIES) story.flush();
        this.conversations.touch(state.id);
    }

    private pushExchange(
        state: ConversationState,
        order: string,
        response: string,
    ): void {
        state.history.push({ role: 'user', content: order });
        state.history.push({ role: 'assistant', content: response });
        if (state.history.length > HISTORY_MAX) {
            state.history.splice(0, state.history.length - HISTORY_MAX);
        }
    }

    /** Public tool entry. Cancels a floating loop on explicit light commands. */
    async callTool(
        toolName: string,
        args: Record<string, unknown> = {},
    ): Promise<unknown> {
        // Une commande lumière explicite périme aussi le run de scène en
        // cours : ses phases restantes (et sa flottante) n'écraseront pas
        // ce que l'utilisateur vient de demander. Les actions internes d'une
        // scène passent par callToolRaw et ne déclenchent pas cette garde.
        if (shouldCancel(toolName)) bumpSceneRun();
        await animationManager.cancelIfAffected(toolName, args);
        return this.callToolInner(toolName, args);
    }

    /**
     * Comme callTool, mais rend le drapeau `isError` du MCP : les appels
     * directs (/tools/:name) le traduisent en HTTP 502 au lieu d'un texte
     * « Erreur : … » en 200 que l'app ne voyait pas.
     */
    async callToolWithStatus(
        toolName: string,
        args: Record<string, unknown> = {},
    ): Promise<{ result: unknown; isError: boolean }> {
        const status = { isError: false };
        const result = await this.toolStatus.run(status, () =>
            this.callTool(toolName, args),
        );
        return { result, isError: status.isError };
    }
    /** Un drapeau par appel : des appels simultanés ne se mélangent pas. */
    private readonly toolStatus = new AsyncLocalStorage<{
        isError: boolean;
    }>();

    /** Guard-free path for AnimationManager loops (avoids self-cancel). */
    async callToolRaw(
        toolName: string,
        args: Record<string, unknown> = {},
    ): Promise<unknown> {
        return this.callToolInner(toolName, args);
    }

    /** Directly calls an MCP tool by name, bypassing the LLM. Used by the /devices REST API. */
    private async callToolInner(
        toolName: string,
        args: Record<string, unknown> = {},
    ): Promise<unknown> {
        // Route to in-process virtual tools first (scene_trigger, _lights_*, …)
        const sceneRunner = (id: string) =>
            runScene(id, (tool, a) => this.callTool(tool, a), {
                notify: (msg) => sendNotification(msg),
                callToolRaw: (tool, a) => this.callToolRaw(tool, a),
            });
        const virtual = await handleVirtualTool(
            {
                id: `direct-${Date.now()}`,
                type: 'function',
                function: {
                    name: toolName,
                    arguments: JSON.stringify(args),
                },
            } as OpenAI.Chat.ChatCompletionMessageToolCall,
            sceneRunner,
            undefined,
            (t, a) => this.callTool(t, a),
        );
        if (virtual) {
            try {
                return JSON.parse(virtual.content);
            } catch {
                return virtual.content;
            }
        }

        // Scene-internal virtual tools (_lights_all_off, _lights_palette, …).
        // Allow direct invocation from automations, bindings, REST, etc.
        if (isVirtualSceneTool(toolName)) {
            await runVirtualAction(
                { tool: toolName, args },
                (t, a) => this.callTool(t, a),
                {
                    notify: (msg) => sendNotification(msg),
                    callToolRaw: (t, a) => this.callToolRaw(t, a),
                },
            );
            return null;
        }

        const collectedTool = this.collectedTools.find(
            (ct) => ct.tool.name === toolName,
        );
        if (!collectedTool) throw new Error(`Tool "${toolName}" not found`);

        const result = await collectedTool.client.callTool({
            name: toolName,
            arguments: args,
        });
        const status = this.toolStatus.getStore();
        if (result.isError && status) status.isError = true;

        const textContent = (result.content as { type: string; text: string }[])
            .filter((c) => c.type === 'text')
            .map((c) => c.text)
            .join('\n');

        try {
            return textContent ? JSON.parse(textContent) : null;
        } catch {
            return textContent || null;
        }
    }

    /** Returns connected MCP servers and tool counts for the dashboard. */
    getStatus(): {
        servers: { name: string; tools: number }[];
        totalTools: number;
    } {
        const map = new Map<string, number>();
        for (const ct of this.collectedTools) {
            map.set(ct.serverName, (map.get(ct.serverName) ?? 0) + 1);
        }
        const servers = Array.from(map.entries()).map(([name, tools]) => ({
            name,
            tools,
        }));
        return { servers, totalTools: this.collectedTools.length };
    }

    /** Returns all collected tools with their schemas, grouped by server. */
    getTools(): {
        serverName: string;
        name: string;
        description: string;
        inputSchema: Record<string, unknown>;
        audience: string[];
        hidden: boolean;
    }[] {
        return this.collectedTools.map((ct) => {
            const schema = ct.tool.inputSchema as Record<string, unknown>;
            const audience = toolAudience(schema);
            return {
                serverName: ct.serverName,
                name: ct.tool.name,
                description: ct.tool.description,
                inputSchema: schema,
                audience,
                // Compat app : « caché » = pas proposé au LLM.
                hidden: !audience.includes('llm'),
            };
        });
    }

    async *simulate(
        id: string,
        body: {
            fromMessageIndex?: number;
            systemPrompt?: string;
            temperature?: number;
        },
        options: { onConversationId?: (id: string) => void },
    ): AsyncGenerator<string, void, unknown> {
        const parentEntries = readStoryEntries(id);
        if (parentEntries.length === 0) {
            yield `Conversation "${id}" introuvable.`;
            return;
        }

        const cut =
            typeof body.fromMessageIndex === 'number'
                ? body.fromMessageIndex
                : parentEntries.length;
        const priorHistory: OpenAI.Chat.ChatCompletionMessageParam[] =
            parentEntries
                .slice(0, cut)
                .filter((e) => e.role === 'user' || e.role === 'assistant')
                .map((e) => ({
                    role: e.role as 'user' | 'assistant',
                    content: e.content,
                }));

        const lastUser = [...parentEntries.slice(0, cut)]
            .reverse()
            .find((e) => e.role === 'user');
        const order = lastUser?.content ?? '';
        if (
            priorHistory.length &&
            priorHistory[priorHistory.length - 1].role === 'user'
        ) {
            priorHistory.pop();
        }

        const state = this.conversations.createBranch(id);
        options.onConversationId?.(state.id);
        const story = state.story;

        const { tools: allTools, activeGroups } = this.buildContext(order);
        const systemPrompt =
            body.systemPrompt ?? this.buildSystemPrompt(activeGroups);
        const temperature = body.temperature ?? 0;

        story.add({
            role: 'system',
            content: systemPrompt,
            tools: allTools.map((t) => t.function.name),
        });
        story.add({ role: 'user', content: order });

        const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [
            { role: 'system', content: systemPrompt },
            ...priorHistory,
            { role: 'user', content: order },
        ];

        const MAX_TURNS = 10;
        let finalResponse = '';
        const toolsChars = JSON.stringify(allTools).length;
        const llm = llmFor('chat', { thinking: true });
        for (let turn = 0; turn < MAX_TURNS; turn++) {
            this.fitContext(
                messages,
                systemPrompt.length + toolsChars,
                1 + priorHistory.length,
                llm.contextTokens,
            );
            const response = await llm.client.chat.completions.create({
                model: llm.model,
                messages,
                tools: allTools.length > 0 ? allTools : undefined,
                tool_choice: allTools.length > 0 ? 'auto' : undefined,
                temperature,
                ...llm.extraBody,
            } as OpenAI.Chat.ChatCompletionCreateParamsNonStreaming);
            const choice = response.choices[0];
            const assistantMessage = choice.message;
            messages.push(assistantMessage);
            if (
                choice.finish_reason === 'stop' ||
                !assistantMessage.tool_calls
            ) {
                finalResponse = stripMarkdownForTts(
                    assistantMessage.content ?? '',
                );
                story.add({ role: 'assistant', content: finalResponse });
                yield finalResponse;
                break;
            }
            await this.runToolCalls(
                assistantMessage.tool_calls,
                story,
                messages,
                'none',
            );
        }
        if (!finalResponse) {
            finalResponse = 'Tâche effectuée.';
            yield finalResponse;
        }

        upsertIndexEntry({
            id: story.id,
            date: new Date(parseInt(story.id)).toISOString().split('T')[0],
            summary: '',
            domotics: false,
            source: 'app',
            finished: false,
            parentId: id,
            sim: {
                temperature,
                systemPromptOverridden: body.systemPrompt !== undefined,
            },
        });

        this.conversations.finalize(story.id);
    }

    async shutdown(): Promise<void> {
        this.closing = true;
        this.conversations.finalizeAll();

        for (const [name, client] of this.clients.entries()) {
            try {
                await client.close();
                Logger.debug(`Disconnected from MCP server "${name}"`);
            } catch (error) {
                Logger.warn(`Error closing client "${name}": ${error}`);
            }
        }
        this.clients.clear();
        this.collectedTools = [];
    }
}
