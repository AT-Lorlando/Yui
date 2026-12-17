// Client du moteur de voix (voice/pocket_engine.py, ou tts_engine.py = XTTS en
// secours ; POST /tts) — partagé par /speak, /order (audio base64 de la
// réponse) et /voice/tts (mode appel de l'app). La voix vient du moteur (voix
// choisie dans le Studio) : le nom envoyé ne sert qu'à XTTS.

/** URL de POST /tts : une ligne vide dans .env vaut l'adresse par défaut. */
export function ttsServerUrl(value: string | undefined): string {
    return value?.trim() || 'http://localhost:18770/tts';
}

const TTS_SERVER_URL = ttsServerUrl(process.env.TTS_SERVER_URL);
/** Racine du moteur (routes /voices). */
export const TTS_ENGINE_URL = TTS_SERVER_URL.replace(/\/tts\/?$/, '');
const TTS_SPEAKER = process.env.XTTS_SPEAKER ?? 'Lilya Stainthorpe';
const TTS_SPEED = parseFloat(process.env.XTTS_SPEED ?? '1.0');

/** WAV synthétisé, ou null si le moteur de voix ne répond pas (dégradation douce). */
export async function synthesizeWav(
    text: string,
    fetchImpl: typeof fetch = fetch,
): Promise<Buffer | null> {
    try {
        const res = await fetchImpl(TTS_SERVER_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                text,
                language: 'fr',
                speaker: TTS_SPEAKER,
                speed: TTS_SPEED,
            }),
            signal: AbortSignal.timeout(20_000),
        });
        if (!res.ok) return null;
        return Buffer.from(await res.arrayBuffer());
    } catch {
        return null;
    }
}

export async function generateTtsAudio(
    text: string,
): Promise<{ base64: string; mime: string } | null> {
    const wav = await synthesizeWav(text);
    return wav ? { base64: wav.toString('base64'), mime: 'audio/wav' } : null;
}
