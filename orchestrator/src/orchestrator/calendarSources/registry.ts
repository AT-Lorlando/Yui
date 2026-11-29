// Point d'accès des lecteurs internes (agendaSecretary, route /calendar/agenda)
// à la vue unifiée, sans dépendre du service ni de ses timers.

import type { AgendaEvent } from '../agendaSecretary';
import type { UnifiedEvent } from './merge';

export interface UnifiedAgendaProvider {
    /** Vue utilisable (cache restauré ou première lecture complète faite). */
    ready(): boolean;
    /** Change quand l'ensemble des sources lues (avec leur empreinte) change. */
    generation(): string;
    agendaEvents(from: string, to: string): AgendaEvent[];
    unifiedEvents(from: string, to: string): UnifiedEvent[];
    /** Fenêtre calculée à la volée (passé compris) : rien d'écrit ni de caché. */
    windowEvents(from: string, to: string): Promise<UnifiedEvent[]>;
}

let provider: UnifiedAgendaProvider | null = null;

export function setCalendarSources(p: UnifiedAgendaProvider | null): void {
    provider = p;
}

export function getCalendarSources(): UnifiedAgendaProvider | null {
    return provider;
}
