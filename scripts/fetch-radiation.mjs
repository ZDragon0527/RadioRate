// 공공데이터포털 "원자력발전소 실시간 주변 방사선량" API를 호출해
// 웹앱이 읽는 정적 JSON(data/radiation.json)을 만든다.
//
// 사용법: RADIORATE_SERVICE_KEY=... node scripts/fetch-radiation.mjs --prev prev.json --out _site/data/radiation.json
//  - 인증키는 환경변수로만 받는다(GitHub Actions Secrets). 결과 파일에는 절대 기록하지 않는다.
//  - --prev: 직전 배포본의 radiation.json. 호출 실패한 본부는 직전 값을 유지(stale 표시)하고,
//            24시간 추이(history)를 이어 붙이는 데 쓴다.
//  - --sample-dir: 테스트용. <dir>/<genName>.xml 파일을 API 응답 대신 읽는다.

import { readFile, writeFile, mkdir, appendFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const PLANT_CODES = ['WS', 'KR', 'SU', 'YK', 'UJ'];
const DEFAULT_ENDPOINT = 'https://apis.data.go.kr/B552041/radiorate/getradiorate';
const HISTORY_WINDOW_MS = 24 * 60 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 20000;
const MAX_ATTEMPTS = 3;
const MAX_RETRY_DELAY_MS = 10000;
const TRANSIENT_CODES = new Set([
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET', 'ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'EAI_AGAIN'
]);

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) args[argv[i].slice(2)] = argv[i + 1];
  }
  return args;
}

function decodeXmlEntities(s) {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&amp;/g, '&');
}

function firstTag(xml, tag) {
  const m = xml.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`));
  return m ? decodeXmlEntities(m[1]).trim() : null;
}

// <item> 하위의 단순 태그를 모두 key/value로 읽는다. (응답 필드명이 바뀌어도 원본을 보존하기 위함)
function parseItems(xml) {
  const items = [];
  for (const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const fields = {};
    for (const f of m[1].matchAll(/<([A-Za-z_][\w.-]*)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/g)) {
      fields[f[1]] = decodeXmlEntities(f[2]).trim();
    }
    items.push(fields);
  }
  return items;
}

function pick(fields, keys) {
  for (const k of keys) {
    if (fields[k] != null && fields[k] !== '') return fields[k];
  }
  return null;
}

// 응답 XML → 측정소 목록. 오류 응답이면 예외.
export function parseResponse(xml) {
  // 공공데이터포털 게이트웨이 오류(인증키 미등록, 트래픽 초과 등)
  const authMsg = firstTag(xml, 'returnAuthMsg');
  const reasonCode = firstTag(xml, 'returnReasonCode');
  if (authMsg || (reasonCode && reasonCode !== '00')) {
    throw new Error(`게이트웨이 오류 ${reasonCode || ''} ${authMsg || firstTag(xml, 'errMsg') || ''}`.trim());
  }
  const maintenance = detectMaintenance(xml);
  if (maintenance) {
    const err = new Error(`제공기관 시스템 점검 중${maintenance.period ? ` (점검 일시: ${maintenance.period})` : ''}`);
    err.maintenance = maintenance;
    throw err;
  }
  const resultCode = firstTag(xml, 'resultCode');
  if (resultCode && !['00', '0', '0000'].includes(resultCode)) {
    throw new Error(`API 오류 ${resultCode} ${firstTag(xml, 'resultMsg') || ''}`.trim());
  }

  const warnings = [];
  const stations = [];
  for (const fields of parseItems(xml)) {
    const rawValue = pick(fields, ['value', 'radiorate', 'doseRate']);
    // 응답 값은 μSv/h(예: 0.093). 높은 값도 그대로 표시해야 하므로 환산·상한 제외를 하지 않는다.
    const value = rawValue == null || rawValue === '' ? NaN : Number(rawValue);
    if (!Number.isFinite(value) || value < 0) {
      warnings.push(`값 해석 불가 항목 제외: ${JSON.stringify(fields)}`);
      continue;
    }
    stations.push({
      name: pick(fields, ['name', 'locNo', 'stationCode']) || '',
      expl: pick(fields, ['expl', 'locName', 'stationName']) || pick(fields, ['name']) || '측정소',
      time: pick(fields, ['time', 'measTime', 'dataTime']) || '',
      value: Math.round(value * 1000) / 1000,
      raw: fields
    });
  }

  const totalCount = Number(firstTag(xml, 'totalCount'));
  if (Number.isFinite(totalCount) && totalCount > stations.length) {
    warnings.push(`totalCount(${totalCount})보다 수신 항목(${stations.length})이 적음 — 페이지 파라미터 확인 필요`);
  }
  if (stations.length === 0) {
    throw new Error(`응답에 측정값(<item>)이 없습니다. [응답 구조: ${describeResponse(xml)}]`);
  }
  return { stations, warnings };
}

// 제공기관이 XML 대신 "시스템 점검 안내" HTML을 정상 응답(200)으로 보내는 경우를 알아본다.
// 2026-12-19 실제 사례: title "시스템 점검 안내", h1 "시스템 점검에 따른 서비스 일시 중단 안내",
// <time> 두 개(시작·종료, 예: "2026년 12월 19일(토) 04:00").
export function detectMaintenance(body) {
  const text = String(body ?? '');
  if (!/^\s*(<!doctype html|<html)/i.test(text)) return null;
  const plain = s => decodeXmlEntities(s.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
  const all = tag => [...text.matchAll(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'g'))]
    .map(m => plain(m[1])).filter(Boolean);
  const notice = [...all('h1'), ...all('title')].find(t => t.includes('점검'));
  if (!notice) return null;
  const times = all('time').slice(0, 2).map(t => t.slice(0, 40));
  return {
    notice: notice.slice(0, 120),
    period: times.join(' ~ ') || null,
    endsAt: times.length >= 2 ? parseKstText(times[1]) : null
  };
}

// "2026년 12월 19일(토) 24:00" 같은 한국 시각 문구 → ISO(UTC). 해석 못 하면 null.
export function parseKstText(s) {
  const m = String(s).match(/(\d{4})\s*[년.-]\s*(\d{1,2})\s*[월.-]\s*(\d{1,2})\D+?(\d{1,2}):(\d{2})/);
  if (!m) return null;
  const [, y, mo, d, h, mi] = m.map(Number);
  return new Date(Date.UTC(y, mo - 1, d, h - 9, mi)).toISOString();
}

// 점검 안내가 실제 점검 기간 안에서만 실패 알림을 생략한다.
// 종료 시각이 지나고 1시간 넘게 계속되거나, 종료 시각을 모르는 채 24시간 넘게 계속되면 다시 알린다.
export function maintenanceSuppressesAlert(m, now = Date.now()) {
  if (!m) return false;
  if (m.endsAt) return now <= Date.parse(m.endsAt) + 60 * 60 * 1000;
  return m.since ? now - Date.parse(m.since) <= 24 * 60 * 60 * 1000 : true;
}

// 측정값이 없을 때 원인을 볼 수 있도록 응답의 "구조"만 요약한다.
// 본문 값은 인증키가 섞일 수 있어 남기지 않고, 결과 코드·건수·태그 이름만 기록한다.
export function describeResponse(body) {
  const text = String(body ?? '');
  const trimmed = text.trim();
  const parts = [`${text.length}자`];
  if (!trimmed) return parts.concat('빈 본문').join(', ');
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const obj = JSON.parse(trimmed);
      parts.push(`JSON 최상위 키=${Object.keys(obj).slice(0, 10).join('/') || '(없음)'}`);
    } catch { parts.push('JSON 형태지만 해석 실패'); }
    return parts.join(', ');
  }
  if (/^<!doctype html|^<html/i.test(trimmed)) {
    // 점검 안내 같은 HTML 페이지: 제목·머리글·시각 문구만 남긴다.
    const plain = s => s.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
    parts.push('HTML 페이지');
    for (const tag of ['title', 'h1', 'h2', 'time']) {
      const found = [...text.matchAll(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'g'))]
        .map(m => plain(decodeXmlEntities(m[1]))).filter(Boolean).slice(0, 3);
      if (found.length) parts.push(`${tag}=${found.join(' | ')}`);
    }
  }
  for (const tag of ['resultCode', 'resultMsg', 'totalCount', 'numOfRows', 'pageNo']) {
    const v = firstTag(text, tag);
    if (v != null) parts.push(`${tag}=${v.slice(0, 60)}`);
  }
  const tags = [...new Set([...text.matchAll(/<([A-Za-z][\w:-]*)[\s>/]/g)].map(m => m[1]))];
  parts.push(`태그=${tags.slice(0, 25).join(',') || '(없음)'}`);
  return parts.join(', ');
}

function buildUrl(endpoint, serviceKey, genName) {
  // Encoding 키(%포함)와 Decoding 키 모두 허용: 한 번 디코딩한 뒤 표준 방식으로 다시 인코딩
  let key = serviceKey.trim();
  if (key.includes('%')) {
    try { key = decodeURIComponent(key); } catch { /* 그대로 사용 */ }
  }
  const url = new URL(endpoint);
  url.searchParams.set('serviceKey', key);
  url.searchParams.set('genName', genName);
  return url.toString();
}

function errorChain(err, seen = new Set()) {
  if (!err || typeof err !== 'object' || seen.has(err) || seen.size >= 20) return [];
  seen.add(err);
  return [err, ...errorChain(err.cause, seen),
    ...(Array.isArray(err.errors) ? err.errors.flatMap(e => errorChain(e, seen)) : [])];
}

export function formatError(err, serviceKey) {
  const details = errorChain(err).map(e =>
    [e.name, e.code, e.message].filter(Boolean).join(': ')).join(' <- ');
  return redactKey(details || String(err), serviceKey).replace(/[\r\n\t]/g, ' ').slice(0, 2000);
}

export function retryAfterMs(value, now = Date.now()) {
  if (value == null || value.trim() === '') return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - now) : null;
}

function isRetryable(err) {
  if (err.status != null) return err.status === 429 || err.status >= 500 && err.status <= 599;
  const chain = errorChain(err);
  return chain.some(e => TRANSIENT_CODES.has(e.code) || e.name === 'TimeoutError') ||
    // Some runtimes omit the cause. When supplied, retry only known transient causes.
    (err.message === 'fetch failed' && !err.cause);
}

export async function fetchPlantXml(code, { endpoint, serviceKey, sampleDir }, {
  fetchImpl = fetch, sleepImpl = sleep, log = console.warn,
  timeoutMs = REQUEST_TIMEOUT_MS, random = Math.random
} = {}) {
  if (sampleDir) return readFile(path.join(sampleDir, `${code}.xml`), 'utf8');
  if (!serviceKey?.trim()) throw new Error('인증키(RADIORATE_SERVICE_KEY)가 설정되지 않았습니다.');
  const url = buildUrl(endpoint, serviceKey, code);
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const started = Date.now();
    try {
      const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status}`);
        err.status = res.status;
        err.retryAfterMs = retryAfterMs(res.headers.get('retry-after'));
        // Do not log response bodies, which may echo credentials. Release the connection.
        await res.body?.cancel();
        throw err;
      }
      return await res.text();
    } catch (err) {
      const delay = err.retryAfterMs ?? (1000 * 2 ** (attempt - 1) + Math.floor(random() * 250));
      // A long Retry-After is not shortened: stop and let the next scheduled run try.
      const retry = attempt < MAX_ATTEMPTS && isRetryable(err) && delay <= MAX_RETRY_DELAY_MS;
      log(`[${code}] 요청 ${attempt}/${MAX_ATTEMPTS}, ${Date.now() - started}ms: ${formatError(err, serviceKey)}` +
        (retry ? `; ${delay}ms 후 재시도` : '; 재시도 종료'));
      if (!retry) throw err;
      await sleepImpl(delay);
    }
  }
}

async function readJson(file) {
  if (!file) return null;
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

// 공개 JSON에 남는 오류 메시지에서 인증키(원문·인코딩·디코딩 형태)를 지운다.
function redactKey(message, serviceKey) {
  let out = String(message || '');
  const key = (serviceKey || '').trim();
  const variants = new Set([key, encodeURIComponent(key)]);
  try {
    const decoded = decodeURIComponent(key);
    variants.add(decoded);
    variants.add(encodeURIComponent(decoded));
    variants.add(new URLSearchParams({ k: decoded }).toString().slice(2));
  } catch { /* ignore */ }
  for (const v of variants) {
    if (v) out = out.split(v).join('***');
  }
  // Remove entire URL queries even when the endpoint or an error adds other parameters.
  return out.replace(/https?:\/\/[^\s<>"']+/gi, value => {
    try {
      const url = new URL(value);
      return `${url.protocol}//${url.host}${url.pathname}${url.search ? '?[redacted]' : ''}`;
    } catch { return '[URL redacted]'; }
  });
}

function average(stations) {
  if (!stations.length) return null;
  return Math.round((stations.reduce((s, x) => s + x.value, 0) / stations.length) * 1000) / 1000;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const out = args.out || 'data/radiation.json';
  const endpoint = process.env.RADIORATE_ENDPOINT || DEFAULT_ENDPOINT;
  const serviceKey = process.env.RADIORATE_SERVICE_KEY || '';
  const prev = await readJson(args.prev);
  const now = new Date();
  const fetchedAt = now.toISOString();

  const plants = {};
  let okCount = 0;
  for (const code of PLANT_CODES) {
    const prevPlant = prev?.plants?.[code];
    try {
      const xml = await fetchPlantXml(code, { endpoint, serviceKey, sampleDir: args['sample-dir'] });
      const { stations, warnings } = parseResponse(xml);
      plants[code] = { ok: true, stale: false, lastSuccessAt: fetchedAt, stations, warnings };
      okCount++;
      // 수집이 성공해도 API가 옛 측정값을 돌려줄 수 있어, 가장 최근 측정 시각을 함께 남긴다.
      const latest = stations.map(s => s.time).filter(Boolean).sort().at(-1) || '없음';
      console.log(`[${code}] ${stations.length}개 측정소 수신 (최신 측정 시각 ${latest})`);
      warnings.forEach(w => console.warn(`[${code}] 경고: ${redactKey(w, serviceKey)}`));
    } catch (err) {
      // 실패 시 직전 수신값을 유지하되 stale로 표시한다. 직전 값도 없으면 빈 목록.
      const message = formatError(err, serviceKey);
      plants[code] = {
        ok: false,
        stale: Boolean(prevPlant?.stations?.length),
        lastSuccessAt: prevPlant?.lastSuccessAt || null,
        stations: prevPlant?.stations || [],
        error: message
      };
      if (err.maintenance) {
        // 점검이 처음 감지된 시각을 이어받아, 종료 시각을 모를 때 경과 시간을 잴 수 있게 한다.
        plants[code].maintenance = { ...err.maintenance,
          since: prevPlant?.maintenance?.since || fetchedAt };
      }
      console.error(`[${code}] 수신 실패: ${message}`);
    }
  }

  // 24시간 추이: 이번에 새로 받은 본부 평균만 기록
  const point = { t: fetchedAt };
  for (const code of PLANT_CODES) {
    if (plants[code].ok) point[code] = average(plants[code].stations);
  }
  const history = (Array.isArray(prev?.history) ? prev.history : [])
    .filter(p => now - new Date(p.t) <= HISTORY_WINDOW_MS);
  if (okCount > 0) history.push(point);

  const result = {
    source: '공공데이터포털 원자력발전소 실시간 주변 방사선량 오픈API',
    endpoint,
    fetchedAt,
    plants,
    history
  };
  await mkdir(path.dirname(out), { recursive: true });
  await writeFile(out, JSON.stringify(result,
    (_, value) => typeof value === 'string' ? redactKey(value, serviceKey) : value, 2));
  console.log(`저장: ${out} (성공 ${okCount}/${PLANT_CODES.length})`);

  if (process.env.GITHUB_OUTPUT) {
    await appendFile(process.env.GITHUB_OUTPUT,
      `ok_count=${okCount}\nfailed_count=${PLANT_CODES.length - okCount}\n`);
  }

  // 전 본부 실패면 워크플로를 실패로 표시해 알림을 받게 한다(게시는 직전 값으로 계속 진행).
  // 단, 전 본부가 제공기관의 예고된 점검 안내를 받은 경우에는 알림 없이 끝낸다(종료 코드 3).
  if (okCount === 0) {
    const allMaintenance = PLANT_CODES.every(c => maintenanceSuppressesAlert(plants[c].maintenance, now.getTime()));
    process.exitCode = allMaintenance ? 3 : 2;
    if (allMaintenance) console.log('전 본부 제공기관 점검 중: 실패 알림을 생략합니다.');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(err => {
    console.error(`수집 처리 오류: ${formatError(err, process.env.RADIORATE_SERVICE_KEY)}`);
    process.exitCode = 1;
  });
}
