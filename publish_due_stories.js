#!/usr/bin/env node
/**
 * Publicador automático de Stories — Tudo Pra Mulher (@tudopramulherbotucatu)
 * Instagram API with Instagram Login (graph.instagram.com/v22.0) — não exige Página do Facebook.
 * Funciona tanto no GitHub Actions (24/7 na nuvem) quanto localmente em Node 20+/22+.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const DIR = __dirname;
const SCHEDULE_PATH = path.join(DIR, 'schedule_dezembro.json');
const STATE_PATH = path.join(DIR, 'published_state.json');

const VER = process.env.IG_API_VERSION || 'v22.0';
const DEFAULT_IG_USER_ID = '17841442312130338';
let IG_USER_ID = (process.env.IG_USER_ID || '').trim();
const ACCESS_TOKEN = (process.env.IG_ACCESS_TOKEN || '').trim();
const HOST = (process.env.IG_API_HOST || '').trim() || (ACCESS_TOKEN.startsWith('EA') ? 'graph.facebook.com' : 'graph.instagram.com');
const IMAGE_BASE_URL = (process.env.IMAGE_BASE_URL || '').trim().replace(/\/+$/, '');
const LOOKBACK_MIN = Number(process.env.LOOKBACK_MINUTES || 120);
const LOOKAHEAD_MIN = Number(process.env.LOOKAHEAD_MINUTES || 6);
const USE_GIT_LOCK = process.env.USE_GIT_LOCK === 'true';
const TZ_OFFSET = '-03:00'; // America/Sao_Paulo

const sleep = ms => new Promise(r => setTimeout(r, ms));

function gitRun(args) {
  return execFileSync('git', args, { cwd: DIR, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function loadState() {
  const base = fs.existsSync(STATE_PATH) ? JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')) : {};
  if (!base.published) base.published = {};
  if (!base.claimed) base.claimed = {};
  return base;
}

function saveState(state) {
  fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2) + '\n', 'utf8');
}

/**
 * Trava atômica pré-publicação (Compare-And-Swap via git push fast-forward):
 * Reserva o Story no GitHub ANTES de chamar a API do Instagram.
 * Se outro runner já reservou/publicou, o git push é rejeitado pelo servidor
 * e o script aborta com 0 chamadas à Meta (matematicamente impossível duplicar).
 */
function acquireGitLock(state, key, storyId) {
  if (!USE_GIT_LOCK) return { ok: true, alreadyHandled: false };
  state.claimed[key] = {
    claimed_at: new Date().toISOString(),
    run_id: process.env.GITHUB_RUN_ID || 'local',
  };
  saveState(state);
  try {
    gitRun(['add', 'published_state.json']);
    gitRun(['commit', '-m', `lock: reservar ${storyId}`]);
    gitRun(['push', 'origin', 'main']);
    console.log(`🔒 Trava atômica confirmada no GitHub para ${key}`);
    return { ok: true, alreadyHandled: false };
  } catch (err) {
    console.warn(`⚠️ Trava atômica rejeitada pelo remoto para ${key}: ${(err.stderr || err.message || '').toString().trim().slice(0, 200)}`);
    try {
      gitRun(['fetch', 'origin', 'main']);
      gitRun(['reset', '--hard', 'origin/main']);
    } catch {}
    const fresh = loadState();
    const handled = Boolean(fresh.published[key] || fresh.claimed[key]);
    if (handled) {
      console.log(`✓ Confirmado após sync: ${key} já foi reservado/publicado por outra execução. Abortando sem duplicar.`);
    }
    return { ok: false, alreadyHandled: handled };
  }
}

async function pushStateWithRetry(commitMsg) {
  if (!USE_GIT_LOCK) return;
  const dirty = gitRun(['status', '--porcelain', 'published_state.json']);
  if (!dirty) return;
  gitRun(['add', 'published_state.json']);
  gitRun(['commit', '-m', commitMsg]);
  for (let i = 1; i <= 3; i++) {
    try {
      gitRun(['pull', '--rebase', 'origin', 'main']);
      gitRun(['push', 'origin', 'main']);
      return;
    } catch (err) {
      console.warn(`Tentativa ${i}/3 de salvar estado falhou: ${(err.stderr || err.message || '').toString().trim().slice(0, 160)}`);
      if (i < 3) await sleep(3000);
    }
  }
  throw new Error('Falha ao sincronizar published_state.json após 3 tentativas.');
}

async function apiGet(endpoint, params = {}) {
  const qs = new URLSearchParams({ ...params, access_token: ACCESS_TOKEN });
  const res = await fetch(`https://${HOST}/${VER}/${endpoint}?${qs}`);
  const data = await res.json();
  if (!res.ok || data.error) throw new Error(`GET ${endpoint} (${res.status}): ${JSON.stringify(data)}`);
  return data;
}

async function apiPost(endpoint, params) {
  const body = new URLSearchParams({ ...params, access_token: ACCESS_TOKEN });
  const res = await fetch(`https://${HOST}/${VER}/${endpoint}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  const data = await res.json();
  if (!res.ok || data.error) throw new Error(`POST ${endpoint} (${res.status}): ${JSON.stringify(data)}`);
  return data;
}

async function resolveUserId() {
  if (IG_USER_ID) return IG_USER_ID;
  const prefix = ACCESS_TOKEN ? ACCESS_TOKEN.slice(0, 2) : '??';
  if (HOST === 'graph.facebook.com') {
    IG_USER_ID = DEFAULT_IG_USER_ID;
    console.log(`Host: ${HOST}/${VER} (token ${prefix}***) | IG_USER_ID=${IG_USER_ID}`);
    return IG_USER_ID;
  }
  try {
    const me = await apiGet('me', { fields: 'user_id,id,username' });
    IG_USER_ID = String(me.user_id || me.id || DEFAULT_IG_USER_ID);
    console.log(`Host: ${HOST}/${VER} (token ${prefix}***) | Conta: @${me.username || '?'} (IG_USER_ID=${IG_USER_ID})`);
  } catch (err) {
    IG_USER_ID = DEFAULT_IG_USER_ID;
    console.log(`Host: ${HOST}/${VER} (token ${prefix}***) | Fallback IG_USER_ID=${IG_USER_ID} (${err.message})`);
  }
  return IG_USER_ID;
}

async function waitContainer(creationId, maxAttempts = 14) {
  let lastStatus = 'UNKNOWN';
  for (let i = 1; i <= maxAttempts; i++) {
    const st = await apiGet(creationId, { fields: 'status_code' });
    lastStatus = st.status_code || 'UNKNOWN';
    if (lastStatus === 'FINISHED') return;
    if (lastStatus === 'ERROR' || lastStatus === 'EXPIRED') {
      throw new Error(`Container ${creationId} status=${lastStatus}`);
    }
    await sleep(3000);
  }
  throw new Error(`Timeout aguardando container ${creationId} (ultimo status=${lastStatus})`);
}

async function probeMediaEndpoint(storyId = 'C08_Lidiane_Toxina_3Regioes590') {
  const uid = await resolveUserId();
  const imageUrl = `${IMAGE_BASE_URL}/${encodeURIComponent(storyId)}.jpg?v=${Date.now()}`;
  const head = await fetch(imageUrl, { method: 'HEAD' });
  if (!head.ok) throw new Error(`Imagem inacessível (${head.status}): ${imageUrl}`);
  console.log(`→ Probe silencioso em POST ${uid}/media (SEM chamar media_publish): ${storyId}`);
  const created = await apiPost(`${uid}/media`, { media_type: 'STORIES', image_url: imageUrl });
  console.log(`✓ PROBE OK (nada publicado no perfil): container ${created.id} criado — API desbloqueada!`);
  return { at: new Date().toISOString(), ok: true, story_id: storyId, creation_id: created.id };
}

async function prepareStoryContainer(storyId) {
  const uid = await resolveUserId();
  const imageUrl = `${IMAGE_BASE_URL}/${encodeURIComponent(storyId)}.jpg?v=${Date.now()}`;
  const head = await fetch(imageUrl, { method: 'HEAD' });
  if (!head.ok) throw new Error(`Imagem inacessível (${head.status}): ${imageUrl}`);

  console.log(`→ Criando Story: ${storyId}`);
  const created = await apiPost(`${uid}/media`, { media_type: 'STORIES', image_url: imageUrl });
  await sleep(3000);
  await waitContainer(created.id);
  return { uid, creationId: created.id };
}

async function finalizeStoryPublish(uid, creationId, storyId) {
  const published = await apiPost(`${uid}/media_publish`, { creation_id: creationId });
  console.log(`✓ Publicado: ${storyId} (media_id=${published.id})`);
  return { creation_id: creationId, media_id: published.id, published_at: new Date().toISOString() };
}

async function publishStory(storyId) {
  const { uid, creationId } = await prepareStoryContainer(storyId);
  return finalizeStoryPublish(uid, creationId, storyId);
}

async function main() {
  const mode = process.env.RUN_MODE || process.argv[2] || '--run';
  const testId = (process.env.TEST_STORY_ID || process.argv[3] || '').trim();

  if (mode === '--test-one' || mode === 'test-one') {
    if (!ACCESS_TOKEN || !IMAGE_BASE_URL) throw new Error('Defina IG_ACCESS_TOKEN e IMAGE_BASE_URL');
    await publishStory(testId || 'C08_Lidiane_Toxina_3Regioes590');
    return;
  }

  if (mode === '--probe' || mode === 'probe') {
    if (!ACCESS_TOKEN || !IMAGE_BASE_URL) throw new Error('Defina IG_ACCESS_TOKEN e IMAGE_BASE_URL');
    const st = loadState();
    try {
      st.last_probe = await probeMediaEndpoint(testId || 'C08_Lidiane_Toxina_3Regioes590');
      delete st.last_error;
      saveState(st);
    } catch (err) {
      const safeMsg = String(err.message || err).replace(/access_token=[^&\s"']+/gi, 'access_token=***');
      console.error(`✗ Probe falhou: ${safeMsg}`);
      st.last_probe = { at: new Date().toISOString(), ok: false, error: safeMsg };
      st.last_error = { at: new Date().toISOString(), key: 'manual_probe', error: safeMsg };
      saveState(st);
      process.exitCode = 1;
    }
    return;
  }

  const sched = JSON.parse(fs.readFileSync(SCHEDULE_PATH, 'utf8'));
  const state = loadState();
  const now = Date.now();
  const lookbackMs = LOOKBACK_MIN * 60 * 1000;
  const lookaheadMs = LOOKAHEAD_MIN * 60 * 1000;

  const due = sched.stories.filter(item => {
    const key = `${item.date}_${item.time}_${item.id}`;
    if (state.published[key] || state.claimed[key]) return false;
    const ts = Date.parse(`${item.date}T${item.time}:00${TZ_OFFSET}`);
    return ts <= (now + lookaheadMs) && (now - ts) <= lookbackMs;
  });

  const pending = sched.stories.filter(item => {
    const key = `${item.date}_${item.time}_${item.id}`;
    return !state.published[key] && !state.claimed[key] && Date.parse(`${item.date}T${item.time}:00${TZ_OFFSET}`) > (now + lookaheadMs);
  });

  const claimedCount = Object.keys(state.claimed).length;
  console.log(`BRT agora: ${new Date(now - 3 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19)} | Publicados: ${Object.keys(state.published).length}/${sched.stories.length} | Em trava: ${claimedCount} | Na janela: ${due.length} | Futuros: ${pending.length}`);

  if (mode === '--dry-run' || mode === 'dry-run') {
    console.log('Na janela:', due.map(d => `${d.date} ${d.time} ${d.id}`));
    console.log('Próximos 8:', pending.slice(0, 8).map(d => `${d.date} ${d.time} ${d.id}`));
    return;
  }

  // Retomada automática ativa (API desbloqueada via token renovado em 19/12 — PROBE OK).
  // Ritmo enxuto: 3 a 4 Stories/dia (máx. 1 Aplicando/dia) até 31/12, 100% automático.

  if (!due.length) {
    console.log('Nenhum Story pendente nesta janela. Encerrando.');
    return;
  }
  // Evita martelar a Meta a cada 15 min durante Action Block (tenta 1x por hora e mantém aviso de falha no e-mail do GitHub)
  if (state.last_error && /API access blocked|"code":200/i.test(state.last_error.error || '') && state.last_error.at) {
    const elapsedMin = (now - Date.parse(state.last_error.at)) / 60000;
    const cooldownMin = Number(process.env.BLOCK_COOLDOWN_MINUTES || 60);
    if (elapsedMin >= 0 && elapsedMin < cooldownMin) {
      console.log(`Aguardando intervalo de segurança (${Math.round(elapsedMin)}/${cooldownMin} min) após bloqueio temporário da Meta (code 200) para não agravar o Action Block. Nova tentativa automática na próxima janela.`);
      return;
    }
  }
  if (!ACCESS_TOKEN || !IMAGE_BASE_URL) throw new Error('Defina IG_ACCESS_TOKEN e IMAGE_BASE_URL nos Secrets/Variables do repositório.');

  let sent = 0;
  let failed = 0;
  for (let i = 0; i < due.length; i++) {
    const item = due[i];
    const key = `${item.date}_${item.time}_${item.id}`;

    // FASE 1: Trava atômica no GitHub ANTES de chamar qualquer endpoint da Meta
    const lock = acquireGitLock(state, key, item.id);
    if (!lock.ok) {
      if (lock.alreadyHandled) continue;
      failed++;
      break;
    }

    // FASE 2: Preparação reversível do container (nada publicado no perfil ainda)
    let prep;
    try {
      prep = await prepareStoryContainer(item.id);
    } catch (err) {
      const safeMsg = String(err.message || err).replace(/access_token=[^&\s"']+/gi, 'access_token=***');
      console.error(`✗ Erro pré-publicação em ${key}: ${safeMsg}`);
      delete state.claimed[key]; // Seguro liberar: media_publish NUNCA foi chamado
      state.last_error = { at: new Date().toISOString(), key, error: safeMsg };
      saveState(state);
      try { await pushStateWithRetry(`chore: liberar trava após erro pré-publicação (${item.id})`); } catch {}
      failed++;
      if (/API access blocked|"code":200/i.test(safeMsg)) {
        console.log('Bloqueio temporário da Meta (code 200) detectado — interrompendo o lote na 1ª tentativa para proteger a conta.');
        break;
      }
      continue;
    }

    // FASE 3: Publicação efetiva (media_publish) — ponto sem retorno
    try {
      state.published[key] = await finalizeStoryPublish(prep.uid, prep.creationId, item.id);
      delete state.claimed[key];
      delete state.last_error;
      saveState(state);
      await pushStateWithRetry('chore: registrar stories publicados');
      sent++;
      if (i < due.length - 1) {
        console.log('Aguardando 10s para preservar a ordem da sequência...');
        await sleep(10000);
      }
    } catch (err) {
      const safeMsg = String(err.message || err).replace(/access_token=[^&\s"']+/gi, 'access_token=***');
      console.error(`✗ Erro em media_publish (${key}): ${safeMsg}`);
      // MANTÉM state.claimed[key] TRAVADO para nunca duplicar em caso de timeout ambíguo!
      if (state.claimed[key]) state.claimed[key].ambiguous_error = safeMsg;
      state.last_error = { at: new Date().toISOString(), key, error: safeMsg };
      saveState(state);
      try { await pushStateWithRetry(`chore: manter trava após erro em media_publish (${item.id})`); } catch {}
      failed++;
      if (/API access blocked|"code":200/i.test(safeMsg)) break;
    }
  }
  console.log(`Rodada finalizada. Enviados agora: ${sent}/${due.length} | Falhas: ${failed}.`);
  if (failed > 0) process.exitCode = 1;
}

main().catch(e => { console.error(e); process.exit(1); });
