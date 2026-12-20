// Arrosage : sorties, rôles et programmes. Seule définition du format de
// data/config/irrigation.json, lue par mcp-irrigation et par l'orchestrateur.
// Les sorties physiques sont ici ; leurs noms et leurs programmes se règlent
// sur la page Arrosage.
import * as fs from 'fs';
import * as path from 'path';
import { dataPath } from './dataPaths';
import Logger from './logger';

export type AmountKey = 'petit' | 'normal' | 'grand';
/** Une vidange retire de l'eau : « arrose tout » ne la lance jamais. */
export type OutputRole = 'arrosage' | 'vidange';
export type IrrigationDeviceKey = 'pompe' | 'vannes';

export interface IrrigationChannel {
    id: string;
    device: IrrigationDeviceKey;
    /** Point Tuya marche/arrêt. */
    dps: number;
    /** Point Tuya du compte à rebours tenu par l'appareil, s'il en a un. */
    countdownDps?: number;
    label: string;
}

export interface IrrigationProgram {
    id: string;
    /** 0 = dimanche … 6 = samedi. */
    days: number[];
    /** Heure locale HH:MM. */
    time: string;
    seconds: number;
    enabled: boolean;
}

export interface IrrigationOutput {
    id: string;
    name: string;
    role: OutputRole;
    /** Sortie branchée : montrée dans l'app et programmable. */
    used: boolean;
    programs: IrrigationProgram[];
}

export interface IrrigationConfig {
    outputs: IrrigationOutput[];
    amounts: Record<AmountKey, number>;
}

export const IRRIGATION_CHANNELS: readonly IrrigationChannel[] = [
    { id: 'A', device: 'pompe', dps: 1, label: 'Pompe 1' },
    { id: 'B', device: 'pompe', dps: 2, label: 'Pompe 2' },
    { id: 'V1', device: 'vannes', dps: 1, countdownDps: 17, label: 'Vanne 1' },
    { id: 'V2', device: 'vannes', dps: 2, countdownDps: 18, label: 'Vanne 2' },
    { id: 'V3', device: 'vannes', dps: 3, countdownDps: 19, label: 'Vanne 3' },
];

export const AMOUNT_KEYS: readonly AmountKey[] = ['petit', 'normal', 'grand'];
export const MAX_IRRIGATION_SECONDS = 1800;

const DEFAULT_AMOUNTS: Record<AmountKey, number> = {
    petit: 20,
    normal: 60,
    grand: 120,
};
const ALL = ['all', 'tout', 'toutes', 'tous', 'les deux'];
const NAME_MAX = 40;

function norm(s: string): string {
    return s
        .normalize('NFD')
        .replace(/\p{Diacritic}/gu, '')
        .trim()
        .toLowerCase();
}

export function isValidSeconds(v: unknown): v is number {
    return (
        Number.isInteger(v) &&
        (v as number) >= 1 &&
        (v as number) <= MAX_IRRIGATION_SECONDS
    );
}

function blankOutput(c: IrrigationChannel): IrrigationOutput {
    return {
        id: c.id,
        name: c.label,
        role: 'arrosage',
        used: false,
        programs: [],
    };
}

function cleanProgram(raw: any, output: string): IrrigationProgram {
    const where = `Programme de « ${output} »`;
    if (
        !raw ||
        typeof raw !== 'object' ||
        typeof raw.id !== 'string' ||
        !raw.id
    )
        throw new Error(`${where} : identifiant manquant.`);
    const days: unknown[] = Array.isArray(raw.days) ? raw.days : [];
    if (
        days.length === 0 ||
        !days.every(
            (d) => Number.isInteger(d) && Number(d) >= 0 && Number(d) <= 6,
        )
    )
        throw new Error(`${where} : choisis au moins un jour.`);
    if (
        typeof raw.time !== 'string' ||
        !/^([01]\d|2[0-3]):[0-5]\d$/.test(raw.time)
    )
        throw new Error(`${where} : heure invalide, format attendu 12:00.`);
    if (!isValidSeconds(raw.seconds))
        throw new Error(
            `${where} : durée invalide, de 1 à ${MAX_IRRIGATION_SECONDS} secondes.`,
        );
    return {
        id: raw.id,
        days: [...new Set(days as number[])].sort((a, b) => a - b),
        time: raw.time,
        seconds: raw.seconds,
        enabled: raw.enabled !== false,
    };
}

function cleanOutput(raw: any, channel: IrrigationChannel): IrrigationOutput {
    const name = typeof raw.name === 'string' ? raw.name.trim() : '';
    if (!name)
        throw new Error(`${channel.label} : le nom ne peut pas être vide.`);
    if (name.length > NAME_MAX)
        throw new Error(
            `« ${name} » : nom trop long, ${NAME_MAX} caractères au plus.`,
        );
    if (ALL.includes(norm(name)))
        throw new Error(
            `« ${name} » est réservé : il désigne toutes les sorties.`,
        );
    const other = IRRIGATION_CHANNELS.find(
        (c) => c.id !== channel.id && norm(c.id) === norm(name),
    );
    if (other)
        throw new Error(
            `« ${name} » désigne déjà la sortie ${other.label} : choisis un autre nom.`,
        );
    const role = raw.role ?? 'arrosage';
    if (role !== 'arrosage' && role !== 'vidange')
        throw new Error(`« ${name} » : rôle inconnu.`);
    return {
        id: channel.id,
        name,
        role,
        used: raw.used === true,
        programs: (Array.isArray(raw.programs) ? raw.programs : []).map(
            (p: unknown) => cleanProgram(p, name),
        ),
    };
}

/** Ancien format : deux pompes A et B, sans rôle ni programme. */
function isLegacy(raw: any): boolean {
    return !!raw && typeof raw === 'object' && !!raw.pumps && !raw.outputs;
}

function fromLegacy(raw: any): unknown {
    return {
        amounts: raw.amounts,
        outputs: ['A', 'B']
            .filter((id) => raw.pumps[id])
            .map((id) => ({ id, name: raw.pumps[id].name, used: true })),
    };
}

function normalize(input: unknown): IrrigationConfig {
    const raw = input as any;
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.outputs))
        throw new Error("Configuration d'arrosage invalide.");

    const given = new Map<string, any>();
    for (const o of raw.outputs) {
        if (!IRRIGATION_CHANNELS.some((c) => c.id === o?.id))
            throw new Error(`Sortie inconnue : ${String(o?.id)}.`);
        given.set(o.id, o);
    }
    const outputs = IRRIGATION_CHANNELS.map((c) =>
        given.has(c.id) ? cleanOutput(given.get(c.id), c) : blankOutput(c),
    );
    const seen = new Set<string>();
    for (const o of outputs.filter((x) => x.used)) {
        if (seen.has(norm(o.name)))
            throw new Error(
                `Deux sorties portent le même nom : « ${o.name} ».`,
            );
        seen.add(norm(o.name));
    }

    const amounts = { ...DEFAULT_AMOUNTS };
    for (const k of AMOUNT_KEYS) {
        const v = raw.amounts?.[k];
        if (v === undefined) continue;
        if (!isValidSeconds(v))
            throw new Error(
                `Quantité « ${k} » : durée invalide, de 1 à ${MAX_IRRIGATION_SECONDS} secondes.`,
            );
        amounts[k] = v;
    }
    return { outputs, amounts };
}

const file = () => dataPath('irrigation.json');

export function readIrrigationConfig(): IrrigationConfig {
    const f = file();
    if (fs.existsSync(f)) {
        try {
            const raw = JSON.parse(fs.readFileSync(f, 'utf8'));
            return normalize(isLegacy(raw) ? fromLegacy(raw) : raw);
        } catch (e) {
            Logger.error(
                `[irrigation] ${f} illisible, aucun programme actif : ${
                    (e as Error).message
                }`,
            );
        }
    }
    return {
        outputs: IRRIGATION_CHANNELS.map(blankOutput),
        amounts: { ...DEFAULT_AMOUNTS },
    };
}

/** Valide puis enregistre. Lève un message destiné à l'utilisateur. */
export function writeIrrigationConfig(raw: unknown): IrrigationConfig {
    // Une page ouverte avant la mise à jour ne connaît ni les vannes ni les
    // programmes : l'enregistrer les effacerait.
    if (isLegacy(raw))
        throw new Error(
            'Cette page date d’avant la mise à jour : recharge-la, puis recommence.',
        );
    const cfg = normalize(raw);
    const f = file();
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(`${f}.tmp`, JSON.stringify(cfg, null, 2));
    fs.renameSync(`${f}.tmp`, f);
    return cfg;
}

/** Cible (id, nom ou « tout ») → sorties. Insensible à la casse et aux accents. */
export function resolveOutputs(
    target: string,
    cfg: IrrigationConfig,
    action: 'start' | 'stop',
): IrrigationOutput[] {
    const t = norm(target);
    if (ALL.includes(t))
        return action === 'stop'
            ? cfg.outputs
            : cfg.outputs.filter((o) => o.used && o.role === 'arrosage');
    // L'identifiant d'abord : les programmes et l'app ne passent que lui.
    const byId = cfg.outputs.filter((o) => norm(o.id) === t);
    const used = cfg.outputs.filter((o) => o.used);
    const found = byId.length ? byId : used.filter((o) => norm(o.name) === t);
    if (!found.length)
        throw new Error(
            `Cible inconnue : « ${target} ». Sorties : ${used
                .map((o) => `« ${o.name} »`)
                .join(', ')} ou « tout ».`,
        );
    return found;
}
