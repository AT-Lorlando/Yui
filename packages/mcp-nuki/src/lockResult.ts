/**
 * Réponse de `/lockAction` du bridge Nuki : HTTP 200 même quand la serrure n'a
 * rien fait (moteur bloqué, serrure hors de portée). Seul `success: true` vaut
 * succès ; sinon on lève, et l'appelant ne touche pas à l'état mémorisé.
 */
export function checkLockAction(data: unknown): void {
    const d = data && typeof data === 'object' ? (data as any) : null;
    if (d?.success === true) return;
    const battery = d?.batteryCritical === true ? ' (pile faible)' : '';
    throw new Error(`La serrure n'a pas exécuté l'ordre${battery}.`);
}
