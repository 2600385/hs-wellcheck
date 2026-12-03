// 나침반(웰체크 활성화 통합 플랫폼) → hs-wellcheck 자동 반영 러너.
// 1) 나침반 웹앱을 브라우저로 열어(사번 입력 전 단계에서 이미 전체 데이터를 불러옴) 오늘자 현황과 월마감 파일
//    스냅샷만 꺼내고, 2) 이 저장소의 index.html을 로컬에서 띄워 runNachimbanSync()로 반영한다 - RAW 파일
//    업로드와 같은 commitCurrentRaw() 경로라 사무소 배정 보호·월마감 잠금 규칙이 그대로 적용됨.
// 저장소가 공개라 Actions 로그도 공개됨 - 나침반 주소는 Secrets(NACHIMBAN_URL)로만 받고, 로그에는 거래처명·
// 금액 같은 실제 데이터 없이 건수/성공 여부만 찍는다.
const fs = require('fs');
const path = require('path');
const { chromium } = require(process.env.PW_MODULE || 'playwright');

let NB_URL = process.env.NACHIMBAN_URL;
const APP_OFFICE = process.env.APP_OFFICE || '경인1';
const INDEX = path.resolve(__dirname, '..', '..', 'index.html');
// 저장소의 index.html을 실제 배포 주소인 것처럼 띄움(요청을 가로채 로컬 파일로 응답) - 별도 서버 없이
// 지금 저장소에 있는 코드 그대로 실행되고, Supabase 등 외부 요청은 평소처럼 나감
const APP_URL = 'https://hs-wellcheck.vercel.app/__nachimban_sync';

// 실패했을 때 무엇을 봤는지 로그로 남김(공개 로그라 거래처 데이터 없이 페이지 제목·프레임 주소의 호스트·
// 나침반 로딩 문구만) - 2026-10-28 GitHub 첫 예약 실행이 "데이터를 불러오지 못했어요"로만 끝나서 원인을 못 봤음
async function describePage(page) {
  const out = { title: await page.title().catch(() => ''), frames: [] };
  for (const f of page.frames()) {
    let host = '';
    try { host = new URL(f.url()).hostname; } catch (e) { /* about:blank 등 */ }
    const st = await f.evaluate(() => {
      const inp = document.querySelector('input');
      const box = document.getElementById('errBox');
      return {
        wc: typeof window.WC_DATA,
        placeholder: inp ? inp.placeholder : null,
        err: box ? box.textContent.slice(0, 200) : null,
        text: ((document.body && document.body.innerText) || '').replace(/\s+/g, ' ').slice(0, 160),
      };
    }).catch((e) => ({ evalError: String(e && e.message).slice(0, 80) }));
    out.frames.push(Object.assign({ host }, st));
  }
  return out;
}

async function readNachimban(browser) {
  const page = await browser.newPage();
  let frame = null, ready = false;
  // 나침반은 데이터를 4번에 나눠 받은 뒤(현황 → 처방 → 간호사 → 웰체크 시트) 앱을 시작하면서 "웰체크 공유
  // 시트" 기반 오늘자 스냅샷(key가 wc로 시작)을 만든다 - 그게 생길 때까지 기다림. Google 쪽이 가끔 느리거나
  // 일시 오류를 내므로 한 번 실패하면 페이지를 새로 열어 한 번 더 시도.
  for (let attempt = 1; attempt <= 2 && !ready; attempt++) {
    frame = null;
    await page.goto(NB_URL, { waitUntil: 'load', timeout: 120000 });
    for (let i = 0; i < 150 && !ready; i++) {
      for (const f of page.frames()) {
        try {
          const st = await f.evaluate(() => {
            const D = window.WC_DATA;
            if (!D || !D.meta) return 0;
            return String(D.meta.current || '').startsWith('wc') ? 2 : 1;
          });
          if (st) frame = f;
          if (st === 2) { ready = true; break; }
        } catch (e) { /* 아직 로드 중인 프레임 */ }
      }
      if (!ready) await page.waitForTimeout(2000);
    }
    if (!ready) console.log(`⚠ ${attempt}번째 시도에서 나침반 오늘자 데이터를 못 찾음:`, JSON.stringify(await describePage(page)));
  }
  if (!frame) {
    const last = await describePage(page);
    if (/does not exist|Page Not Found/i.test(last.title + ' ' + ((last.frames[0] || {}).text || ''))) {
      throw new Error('Google이 "그런 파일이 없다(Page Not Found)"고 해요 - 등록한 NACHIMBAN_URL 주소가 나침반 주소와 다를 가능성이 커요. 나침반 주소를 그대로 다시 복사해서 시크릿을 수정해 주세요.');
    }
    throw new Error('나침반 데이터를 불러오지 못했어요(페이지 구조가 바뀌었거나 접속 실패).');
  }
  if (!ready) console.log('⚠ 웰체크 공유 시트(오늘자)가 아직 안 만들어져서 나침반의 최신 회사 파일 스냅샷으로 반영합니다.');
  const data = await frame.evaluate(() => {
    const D = window.WC_DATA;
    const cur = D.snapshots.find((s) => s.key === D.meta.current);
    const pick = (s) => ({ key: s.key, month: s.month, asOf: s.asOf, label: s.label, final: !!s.final, off: s.off, mr: s.mr, accounts: s.accounts });
    const finals = D.snapshots.filter((s) => s.final && s !== cur && (s.accounts || []).length);
    // 오늘자 시트에 아직 없는 신규 거래처를 채우는 데 쓰는, 이번 달 최신 회사 파일 스냅샷
    const files = D.snapshots.filter((s) => cur && s !== cur && !s.final && !String(s.key).startsWith('wc') && s.month === cur.month && (s.accounts || []).length)
      .sort((a, b) => String(a.asOf) < String(b.asOf) ? -1 : 1);
    const latestFile = files.length ? [files[files.length - 1]] : [];
    // 월별 사무소·담당자 지표(목표·활성처·등급·청구) - 나침반 월별 스냅샷(wc2026-01 ...). 거래처 목록은 빼고 가볍게
    const monthly = D.snapshots.filter((s) => s !== cur && String(s.key).startsWith('wc') && (s.off || []).length)
      .map((s) => ({ key: s.key, month: s.month, asOf: s.asOf, label: s.label, final: false, monthly: true, off: s.off, mr: s.mr,
        // 거래처별 월 기록(그래프용) - 8월부터만, 필요한 칸만 골라 가볍게
        accounts: String(s.month || '') >= '2026-08' ? (s.accounts || []).map((a) => ({ biz: a.biz, off: a.off, wcIlPat: a.wcIlPat, amt: a.amt,
          careCnt: a.careCnt, eduCnt: a.eduCnt, mgmtCnt: a.mgmtCnt, evalCnt: a.evalCnt })) : undefined }));
    // 원본(웰체크 시트, D.wc.byBiz) - 앱이 거래처별 숫자를 나침반 화면 대신 여기서 바로 계산함(사용자 지시 11/16).
    // 거래처마다 [이름, 이번 달 값, 지난달 값, 마지막 동기화]만, 담당 명단(D.wc.owner.byBiz)은 [사무소, 담당자, 제외 여부, 이름]만 보냄.
    // 나침반 화면은 담당 명단에 없는 신규 거래처를 통째로 빼서(실사례: 경인1 굿프라임메디컬의원) 원본과 달라짐
    const W = D.wc || {};
    const mi = cur ? (W.months || []).indexOf(cur.month) : -1;
    const rows = {}, owner = {};
    if (mi >= 0) {
      Object.keys(W.byBiz || {}).forEach((b) => {
        const w = W.byBiz[b] || {};
        rows[b] = [w.name || '', (w.m || [])[mi] || null, mi > 0 ? (w.m || [])[mi - 1] || null : null, w.sync || ''];
      });
      const O = (W.owner && W.owner.byBiz) || {};
      Object.keys(O).forEach((b) => { const o = O[b] || {}; owner[b] = [o.off || '', o.mr || '', o.excl ? 1 : 0, o.name || '']; });
    }
    return { meta: { current: D.meta.current }, wc: { updated: D.wc && D.wc.updated, month: cur ? cur.month : '', fields: W.fields || [], rows, owner },
      snapshots: [cur].concat(latestFile, finals).filter(Boolean).map(pick).concat(monthly) };
  });
  await page.close();
  return data;
}

async function applyToApp(browser, data) {
  const page = await browser.newPage();
  page.on('dialog', (d) => d.accept());
  const html = fs.readFileSync(INDEX);
  await page.route(APP_URL, (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html }));
  await page.goto(APP_URL, { waitUntil: 'load', timeout: 120000 });
  await page.waitForFunction(() => typeof window.runNachimbanSync === 'function' && typeof window.db !== 'undefined', null, { timeout: 60000 });
  return page.evaluate(async ({ data, office }) => {
    window.alert = () => {};
    window.confirm = () => true;
    // 업로드 권한(관리자 "전체" 업로드)과 같은 조건으로 실행
    currentUser = { id: 0, emp_no: 'nachimban-bot', name: '나침반 자동', role: '관리자', office: office };
    currentOffice = office;
    IMPORT_MODE = 'full';
    return runNachimbanSync(data);
  }, { data, office: APP_OFFICE });
}

// Supabase 주소·공개키는 앱(index.html)에 이미 들어있는 값을 그대로 읽어서 씀(중복 관리 방지)
const INDEX_SRC = fs.readFileSync(INDEX, 'utf8');
const SUPA_URL = (INDEX_SRC.match(/var SUPA_URL='([^']+)'/) || [])[1];
const SUPA_KEY = (INDEX_SRC.match(/var SUPA_KEY='([^']+)'/) || [])[1];
const kstToday = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);

async function supa(pathAndQuery, opts) {
  const res = await fetch(`${SUPA_URL}/rest/v1/${pathAndQuery}`, Object.assign({
    headers: { apikey: SUPA_KEY, Authorization: `Bearer ${SUPA_KEY}`, 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates' },
  }, opts || {}));
  if (!res.ok) throw new Error(`Supabase ${res.status}`);
  return res.status === 204 ? null : res.json().catch(() => null);
}
// 앱 사이드바가 읽는 자동 갱신 상태(sync_status) - 실패하면 화면에 "오늘 자동 갱신 실패: 이유"가 바로 뜨게 함
// (2026-10-28~30 사흘 동안 실패해도 앱엔 아무 표시가 없어서 사용자가 직접 발견해야 했음)
async function reportStatus(ok, message, sourceDate) {
  try {
    const row = { key: 'nachimban', ok, message: message || '', ran_at: new Date().toISOString() };
    if (sourceDate) row.source_date = sourceDate;
    await supa('sync_status?on_conflict=key', { method: 'POST', body: JSON.stringify(row) });
  } catch (e) { console.error('상태 기록 실패:', e.message); }
}
async function fail(userMessage, logMessage) {
  console.error(logMessage || userMessage);
  await reportStatus(false, userMessage);
  process.exit(1);
}

(async () => {
  // 예약 실행은 GitHub 사정으로 몇 시간씩 늦게 시작되는 날이 많아서(10/28~30 06:52 예약이 실제로는 09:46~10:22
  // 시작) 아침에 여러 번 예약해 둠 - 그중 먼저 성공한 게 있으면 나머지는 나침반을 열기 전에 바로 끝냄
  if (process.env.SKIP_IF_DONE === '1' && SUPA_URL) {
    try {
      const rows = await supa(`import_log?select=source_date&import_type=eq.nachimban&office=eq.${encodeURIComponent(APP_OFFICE)}`);
      if (rows && rows[0] && rows[0].source_date >= kstToday()) {
        console.log(`오늘(${kstToday()}) 자동 반영은 이미 끝나 있어서 건너뜀`);
        return;
      }
    } catch (e) { console.log('반영 여부 확인 실패 - 그냥 진행:', e.message); }
  }
  if (!NB_URL) return fail('나침반 주소가 GitHub에 등록되지 않음', 'NACHIMBAN_URL 시크릿이 없어요. 저장소 Settings → Secrets and variables → Actions에 나침반 주소를 등록해 주세요.');
  // 시크릿을 붙여넣을 때 앞뒤 공백·줄바꿈이 같이 들어가는 경우가 많아서 정리하고, 주소 형식만 확인(주소 자체는 안 찍음)
  NB_URL = NB_URL.trim();
  try {
    const u = new URL(NB_URL);
    // 주소 자체 대신 지문(sha256 앞 8자리)과 길이만 찍어서, 등록한 주소가 맞는지 공개 로그로도 대조할 수 있게 함
    const fp = require('crypto').createHash('sha256').update(NB_URL).digest('hex').slice(0, 8);
    console.log(`나침반 주소 확인: ${u.hostname}, ${u.pathname.endsWith('/exec') ? '/exec로 끝남(정상)' : '⚠ /exec로 끝나지 않음 - 주소를 다시 확인해 주세요'}, 길이 ${NB_URL.length}자, 지문 ${fp}`);
    if (NB_URL.includes('…') || NB_URL.includes('...')) {
      return fail('GitHub에 등록된 나침반 주소가 "…"로 줄여진 주소예요 - 전체 주소로 다시 등록해 주세요');
    }
  } catch (e) {
    return fail('GitHub에 등록된 나침반 주소 형식이 틀림 - 전체 주소로 다시 등록해 주세요');
  }
  const launchOpts = {};
  if (process.env.CHROME_PATH) launchOpts.executablePath = process.env.CHROME_PATH;
  if (process.env.PW_PROXY) launchOpts.proxy = { server: process.env.PW_PROXY };
  const browser = await chromium.launch(launchOpts);
  try {
    let data;
    try {
      data = await readNachimban(browser);
    } catch (e) {
      const notFound = /Page Not Found|그런 파일이 없다/.test(String(e && e.message));
      return await fail(notFound ? 'GitHub에 등록된 나침반 주소가 틀림(Google: 페이지 없음) - 전체 주소로 다시 등록해 주세요' : '나침반 사이트 접속 실패 - 다음 예약 때 다시 시도해요', '실행 오류: ' + (e && e.message));
    }
    const cur = data.snapshots[0] || {};
    console.log(`나침반 데이터: ${cur.key} (${cur.asOf}), 거래처 ${(cur.accounts || []).length}곳, 회사 파일 스냅샷 ${data.snapshots.filter((s) => s !== cur && !s.monthly).length}개 · 월별 지표 ${data.snapshots.filter((s) => s.monthly).length}개월`);
    // [2026-12-03] 나침반이 가끔 지난달 화면을 "오늘자"로 내놓음(실사례: 12/2 밤 실행에서 오늘자가 wc2026-09(9/30)으로 읽혀,
    // 9월을 "이번 달"로 보고 9월 거래처 월 기록·담당자 지표·지난달 기준값을 다시 씀). 이미 반영한 날짜보다 옛날 데이터면
    // 아무것도 쓰지 않고 멈춤(앱 상태 표시는 마지막 성공 그대로 둠 - 다음 예약 실행에서 다시 시도)
    try {
      const last = await supa(`import_log?select=source_date&import_type=eq.nachimban&office=eq.${encodeURIComponent(APP_OFFICE)}&order=source_date.desc&limit=1`);
      const lastDate = last && last[0] && String(last[0].source_date || '').slice(0, 10);
      const curDate = String(cur.asOf || '').slice(0, 10);
      if (lastDate && curDate && curDate < lastDate) {
        console.error(`⚠ 나침반이 이미 반영한 날짜(${lastDate})보다 옛날 데이터(${curDate}, ${cur.key})를 보여줘서 이번엔 반영하지 않음`);
        process.exit(1);
      }
    } catch (e) { console.log('반영 날짜 확인 실패 - 그냥 진행:', e.message); }
    const res = await applyToApp(browser, data);
    const c = res.commit || {};
    const f = res.finals || {};
    console.log(`반영 결과: ${res.ok ? '성공' : '실패'} · 기준일 ${res.asOf || '-'} · 거래처 ${c.clinics || 0}곳 · 사무소 ${c.offices || 0}곳 · 사무소 표기 다른 거래처 ${c.conflicts || 0}곳`
      + ` · 오늘자 시트에 없어 회사 파일(${res.fileSnap || '-'})로 채운 거래처 ${res.filled || 0}곳`
      + ` · ${res.fromWc ? '원본(웰체크 시트) 기준' : '⚠ 원본 없음 - 나침반 목록 기준'} · 원본 거래처 ${Object.keys((data.wc || {}).rows || {}).length}곳`
      + ` · 나침반 담당 명단에 없어 앱 등록 정보로 넣은 거래처 ${res.ownerless || 0}곳`
      + ` · 지난달 마감 갱신 ${f.rows || 0}건${(f.months || []).length ? '(' + f.months.join(',') + ')' : ''}`
      + ` · 새로 등록한 담당자 ${((res.managersAdded || {}).added || []).length}명`
      + ` · 사번 채운 담당자 ${((res.managersAdded || {}).sabunFilled || []).length}명`
      + ` · 거래처 월 기록 ${(res.clinicMonthly || {}).rows || 0}건${(res.clinicMonthly || {}).months && res.clinicMonthly.months.length ? '(' + res.clinicMonthly.months.join(',') + ')' : ''}${(res.clinicMonthly || {}).error ? ' 저장 실패: ' + String(res.clinicMonthly.error).slice(0, 80) : ''}`
      + ` · 월별 지표 ${(res.monthly || {}).rows || 0}건${(res.monthly || {}).months && res.monthly.months.length ? '(' + res.monthly.months[0] + '~' + res.monthly.months[res.monthly.months.length - 1] + ')' : ''}${(res.monthly || {}).error ? ' 저장 실패: ' + String(res.monthly.error).slice(0, 80) : ''}`);
    if (!res.ok) {
      const why = res.error || c.claimError || f.error || '알 수 없음';
      return await fail('나침반 데이터 저장 실패: ' + String(why).slice(0, 80), '실패 원인: ' + why);
    }
    await reportStatus(true, '', res.asOf);
  } finally {
    await browser.close();
  }
})().catch(async (e) => {
  await reportStatus(false, '자동 갱신 중 오류: ' + String(e && e.message ? e.message : e).slice(0, 80));
  console.error('실행 오류:', e && e.message ? e.message : e);
  process.exit(1);
});
