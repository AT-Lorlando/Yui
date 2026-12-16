import assert from 'assert';
import { isMusicPlaying } from './hueRemotes';

// La molette règle le volume par Spotify : c'est Spotify qui dit si la musique
// joue. Un tool en erreur rend du TEXTE, sans lever : l'ancien passage par
// wiim_status (« WIIM_IP non configurée ») concluait toujours « rien ne joue ».
async function run(): Promise<void> {
    const called: string[] = [];
    const callTool = async (name: string) => {
        called.push(name);
        return name === 'get_playback_state'
            ? { playing: true, device: { name: 'Sono', volume: 24 } }
            : 'WIIM_IP non configurée dans .env';
    };
    assert.strictEqual(await isMusicPlaying({ callTool } as any), true);
    assert.deepStrictEqual(called, ['get_playback_state']);
    console.log('All hueRemotesMusic tests passed');
}

run()
    .then(() => process.exit(0))
    .catch((e) => {
        console.error(e);
        process.exit(1);
    });
