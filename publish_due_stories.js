#!/usr/bin/env node
/**
 * Publicador automático de Stories — Tudo Pra Mulher (@tudopramulherbotucatu)
 * Instagram API with Instagram Login (graph.instagram.com/v22.0) — não exige Página do Facebook.
 * Funciona tanto no GitHub Actions (24/7 na nuvem) quanto localmente em Node 20+/22+.
 */
const fs = require('fs');
const path = require('path');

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
const TZ_OFFSET = '-03:00'; // America/Sao_Paulo

const sleep = ms => new Promise(r => setTimeout(r, ms));

function loadState() {
  if (!fs.existsSync(STATE_PATH)) return { published: {} };
  return JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
}

function saveState(state) {
  fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2) + '\n', 'utf8');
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

async function publishStory(storyId) {
  const uid = await resolveUserId();
  const imageUrl = `${IMAGE_BASE_URL}/${encodeURIComponent(storyId)}.jpg?v=${Date.now()}`;
  const head = await fetch(imageUrl, { method: 'HEAD' });
  if (!head.ok) throw new Error(`Imagem inacessível (${head.status}): ${imageUrl}`);

  console.log(`→ Criando Story: ${storyId}`);
  const created = await apiPost(`${uid}/media`, { media_type: 'STORIES', image_url: imageUrl });
  await sleep(3000);
  await waitContainer(created.id);
  const published = await apiPost(`${uid}/media_publish`, { creation_id: created.id });
  console.log(`✓ Publicado: ${storyId} (media_id=${published.id})`);
  return { creation_id: created.id, media_id: published.id, published_at: new Date().toISOString() };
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
    if (state.published[key]) return false;
    const ts = Date.parse(`${item.date}T${item.time}:00${TZ_OFFSET}`);
    return ts <= (now + lookaheadMs) && (now - ts) <= lookbackMs;
  });

  const pending = sched.stories.filter(item => {
    const key = `${item.date}_${item.time}_${item.id}`;
    return !state.published[key] && Date.parse(`${item.date}T${item.time}:00${TZ_OFFSET}`) > (now + lookaheadMs);
  });

  console.log(`BRT agora: ${new Date(now - 3 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19)} | Publicados: ${Object.keys(state.published).length}/${sched.stories.length} | Na janela: ${due.length} | Futuros: ${pending.length}`);

  if (mode === '--dry-run' || mode === 'dry-run') {
    console.log('Na janela:', due.map(d => `${d.date} ${d.time} ${d.id}`));
    console.log('Próximos 8:', pending.slice(0, 8).map(d => `${d.date} ${d.time} ${d.id}`));
    return;
  }

  // Pausa até 24/12 00:00 BRT (14/12 a 23/12 agendados via Meta Business Suite para garantir 100% dos Stories sem duplicação).
  // Executa 1 teste silencioso (POST /media sem publicar) em 17/12 >= 08h e, se ainda travado, outro em 21/12 >= 20h antes da retomada de 22/12.
  const PAUSE_UNTIL_ISO = '2026-12-24T00:00:00-03:00';
  const PROBE1_ISO = '2026-12-17T08:00:00-03:00';
  const PROBE2_ISO = '2026-12-21T20:00:00-03:00';
  if (now < Date.parse(PAUSE_UNTIL_ISO)) {
    const needProbe1 = now >= Date.parse(PROBE1_ISO) && !state.probe_17dez;
    const needProbe2 = now >= Date.parse(PROBE2_ISO) && !state.probe_21dez && (!state.probe_17dez || !state.probe_17dez.ok);
    if (needProbe1 || needProbe2) {
      const probeKey = needProbe1 ? 'probe_17dez' : 'probe_21dez';
      console.log(`Executando teste silencioso único (${probeKey}) em POST /media SEM publicar Story no perfil...`);
      try {
        if (!ACCESS_TOKEN || !IMAGE_BASE_URL) throw new Error('Defina IG_ACCESS_TOKEN e IMAGE_BASE_URL');
        state[probeKey] = await probeMediaEndpoint('C08_Lidiane_Toxina_3Regioes590');
        delete state.last_error;
        saveState(state);
        console.log(`✓ ${probeKey} OK! API liberada. Retomada automática em ${PAUSE_UNTIL_ISO}.`);
      } catch (err) {
        const safeMsg = String(err.message || err).replace(/access_token=[^&\s"']+/gi, 'access_token=***');
        console.error(`✗ ${probeKey} ainda bloqueado: ${safeMsg}`);
        state[probeKey] = { at: new Date().toISOString(), ok: false, error: safeMsg };
        state.last_error = { at: new Date().toISOString(), key: probeKey, error: safeMsg };
        saveState(state);
        console.log(`Mantendo pausa segura até ${PAUSE_UNTIL_ISO} sem martelar a API.`);
      }
      return;
    }
    console.log(`Robô pausado até ${PAUSE_UNTIL_ISO} (14/12 a 23/12 agendados no Meta Business Suite). Zero chamadas enviadas à Meta.`);
    return;
  }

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
  for (let i = 0; i < due.length; i++) {
    const item = due[i];
    const key = `${item.date}_${item.time}_${item.id}`;
    try {
      state.published[key] = await publishStory(item.id);
      delete state.last_error;
      saveState(state);
      sent++;
      if (i < due.length - 1) {
        console.log('Aguardando 10s para preservar a ordem da sequência...');
        await sleep(10000);
      }
    } catch (err) {
      const safeMsg = String(err.message || err).replace(/access_token=[^&\s"']+/gi, 'access_token=***');
      console.error(`✗ Erro em ${key}: ${safeMsg}`);
      state.last_error = { at: new Date().toISOString(), key, error: safeMsg };
      saveState(state);
      if (/API access blocked|"code":200/i.test(safeMsg)) {
        console.log('Bloqueio temporário da Meta (code 200) detectado — interrompendo o lote na 1ª tentativa para proteger a conta.');
        break;
      }
    }
  }
  console.log(`Rodada finalizada. Enviados agora: ${sent}/${due.length}.`);
  if (due.length > 0 && sent < due.length) process.exitCode = 1;
}

main().catch(e => { console.error(e); process.exit(1); });
