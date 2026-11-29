// Occurrence d'une source d'agenda (Google ou ICS), avant renommage et fusion.

export interface SourceOccurrence {
    /** google : `g:<sourceId>:<eventId>` ; ics : `ics:<sourceId>:<UID>` pour un
     *  événement unique (un déplacement garde la clé), `ics:<sourceId>:<UID>:<orig>`
     *  pour une instance de série ou une modification (orig = YYYYMMDD ou
     *  YYYYMMDDTHHMM, heure de Paris, du début ORIGINAL). */
    key: string;
    sourceId: string;
    /** Id Google de l'événement (null pour l'ICS). */
    eventId: string | null;
    title: string;
    date: string;
    endDate: string | null;
    start: string | null;
    durationMin: number | null;
    allDay: boolean;
    location: string | null;
    description: string | null;
    attendees: string[];
    meetLink: string | null;
    ruleId: string | null;
    yuiInstance: string | null;
    yuiUnified: boolean;
}
