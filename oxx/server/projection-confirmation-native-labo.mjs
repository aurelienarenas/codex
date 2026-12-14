import { createHash } from 'node:crypto';

const sha = (valeur) => createHash('sha256').update(valeur).digest('hex');
const empreinte = /^[a-f0-9]{64}$/u;
const tailleMaximale = 256 * 1024;

export function rapprocherConfirmationNative({ projet, session, epoqueOrigine, revision, tour }, preuve) {
  const { tentative, trace } = preuve ?? {};
  if (!tentative || tentative.projet !== projet || tentative.session !== session ||
      tentative.epoque !== epoqueOrigine || tentative.revision !== revision || tentative.tour !== tour ||
      !(Number.isSafeInteger(tentative.requestId) || typeof tentative.requestId === 'string' && tentative.requestId.length > 0) ||
      typeof tentative.appel !== 'string' || !tentative.appel || tentative.appel.length > 256 ||
      typeof tentative.argumentsSha256 !== 'string' || !empreinte.test(tentative.argumentsSha256) ||
      typeof tentative.sortieSha256 !== 'string' || !empreinte.test(tentative.sortieSha256) ||
      typeof trace !== 'string' || Buffer.byteLength(trace, 'utf8') > tailleMaximale) return;

  let lignes;
  try { lignes = trace.trimEnd().split('\n').map((ligne) => JSON.parse(ligne)); }
  catch { return; }
  const [meta, ...evenements] = lignes;
  if (meta?.type !== 'session_meta' || meta.payload?.id !== session ||
      evenements.some((ligne) => !ligne || typeof ligne !== 'object' || Array.isArray(ligne) ||
        typeof ligne.type !== 'string' || ligne.type === 'session_meta')) return;
  const debuts = evenements.filter((ligne) => ligne.type === 'event_msg' && ligne.payload?.type === 'task_started');
  if (debuts.length !== 1 || debuts[0].payload.turn_id !== tour) return;

  const indices = [];
  for (const [index, ligne] of evenements.entries()) {
    if (ligne.type === 'response_item' && ligne.payload?.call_id === tentative.appel) indices.push(index);
  }
  if (indices.length !== 2 || indices[0] <= evenements.indexOf(debuts[0])) return;
  const [appel, resultat] = indices.map((index) => evenements[index].payload);
  if (appel.type !== 'function_call' || appel.name !== 'request_user_input' ||
      typeof appel.arguments !== 'string' || sha(appel.arguments) !== tentative.argumentsSha256 ||
      resultat.type !== 'function_call_output' || typeof resultat.output !== 'string' ||
      sha(resultat.output) !== tentative.sortieSha256) return;

  return JSON.stringify(['confirmation_native', tour, sha(tentative.appel)]);
}
