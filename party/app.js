// Party bill split page. Three states:
//   /party/                 landing: create a party
//   /party/<id>             view: everyone with the link sees the sums and can tick transfers
//   /party/<id>?key=<key>   edit: the owner changes people, kitty and items (autosaved)
// /party/?id=<id> works too, for hosting without a rewrite.
import { calculate, fmt, transferText, summaryText, removeBlocker, nameOf, POOL } from './calc.js';
import * as api from './api.js';

const $ = s => document.querySelector(s);
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => Array.from(crypto.getRandomValues(new Uint8Array(6)), b => b.toString(36).padStart(2, '0')).join('').slice(0, 9);

const SAVE_DELAY = 800, POLL_MS = 15000;
const url = new URL(location.href);
const partyId = url.searchParams.get('id') || (url.pathname.match(/^\/party\/([A-Za-z0-9_-]{22})\/?$/) || [])[1] || '';
const editKey = url.searchParams.get('key') || '';

let S = null;            // { title, people, items, pool }
let done = {};           // transfer key -> true, shared by everyone
let version = 0;         // the version S was loaded at or last saved as
let canEdit = false;
let dirty = false;       // local edits not yet saved
let saving = false;
let conflict = false;    // the server has a newer version than ours; saving stops until reload
let saveTimer = null;
let last = null;         // last calculate() result

const blank = () => ({ title: '', people: [], items: [], pool: [] });
function normalise(d) {
  const s = { ...blank(), ...(d && typeof d === 'object' ? d : {}) };
  for (const k of ['people', 'items', 'pool']) if (!Array.isArray(s[k])) s[k] = [];
  s.items.forEach(it => { if (!Array.isArray(it.shares)) it.shares = []; });
  return s;
}
function sample() {
  const P = ['กัน', 'บอม', 'ฝน', 'เจ', 'มิ้นท์', 'ต้น'].map(name => ({ id: uid(), name }));
  const [a, b, c, d, m, t] = P.map(p => p.id), all = P.map(p => p.id);
  return { title: 'ปาร์ตี้พูลวิลล่า', people: P,
    items: [
      { id: uid(), name: 'ค่าพูลวิลล่า 1 คืน', price: '9000', payer: a, shares: all },
      { id: uid(), name: 'หมูกระทะ ของสด', price: '2400', payer: POOL, shares: all },
      { id: uid(), name: 'น้ำแข็ง ขนม', price: '450', payer: POOL, shares: all },
      { id: uid(), name: 'เหล้า เบียร์ มิกเซอร์', price: '1800', payer: b, shares: [a, b, d, t] },
      { id: uid(), name: 'น้ำมัน+ทางด่วน รถกัน', price: '900', payer: a, shares: [a, b, d] },
      { id: uid(), name: 'น้ำมัน+ทางด่วน รถต้น', price: '1000', payer: t, shares: [c, m, t] },
      { id: uid(), name: 'มัดจำส่วนที่ถูกหัก (แก้วแตก)', price: '500', payer: a, shares: all }],
    pool: [{ id: uid(), pid: a, amt: '1000' }, { id: uid(), pid: b, amt: '1000' }, { id: uid(), pid: d, amt: '1000' }] };
}

/* ---------- messages ---------- */
function errText(e) {
  const m = e && e.message;
  if (m === 'network') return 'เชื่อมต่อไม่ได้ ตรวจอินเทอร์เน็ตแล้วลองอีกครั้ง';
  if (m === 'forbidden') return 'ลิงก์แก้ไม่ถูกต้อง เปิดได้แค่โหมดดู';
  if (m === 'not_found') return 'ไม่พบปาร์ตี้นี้ ลิงก์อาจพิมพ์ผิด';
  if (m === 'too_large') return 'ข้อมูลใหญ่เกินกว่าจะบันทึกได้ ลองลดจำนวนรายการ';
  if (m === 'too_many_transfers') return 'ติ๊กโอนแล้วในปาร์ตี้นี้ครบจำนวนที่รับได้แล้ว';
  return 'เกิดข้อผิดพลาด ลองอีกครั้ง';
}
function setSave(text, err) { const el = $('#saveSt'); el.textContent = text; el.className = err ? 'err' : ''; }
function showConflict(msg) {
  conflict = true;
  $('#bannerMsg').textContent = msg;
  $('#banner').hidden = false;
  setSave('ยังไม่บันทึก', true);
}

/* ---------- rendering ---------- */
const opts = sel => S.people.map(p => `<option value="${esc(p.id)}"${p.id === sel ? ' selected' : ''}>${esc(p.name)}</option>`).join('');

function rPeople() {
  $('#people').innerHTML = S.people.length ? S.people.map(p => canEdit
    ? `<li><input value="${esc(p.name)}" data-pid="${esc(p.id)}" aria-label="ชื่อ"><button class="x" data-delp="${esc(p.id)}" aria-label="ลบ ${esc(p.name)}">×</button></li>`
    : `<li class="v">${esc(p.name)}</li>`).join('') : '<li class="empty">ยังไม่มีคน</li>';
}
function rPool() {
  $('#pool').innerHTML = S.pool.map(c => canEdit
    ? `<li class="prow" data-cid="${esc(c.id)}"><select data-c="pid" aria-label="คนใส่เงิน">${opts(c.pid)}</select><input type="text" inputmode="decimal" value="${esc(c.amt || '')}" placeholder="บาท" data-c="amt" aria-label="จำนวนเงิน"><button class="x" data-delc aria-label="ลบ">×</button></li>`
    : `<li class="prow v"><span>${esc(nameOf(S, c.pid))}</span><span>${esc(c.amt || '0')} บาท</span></li>`).join('');
}
function rItems() {
  $('#items').innerHTML = S.items.length ? S.items.map(it => {
    if (!canEdit) {
      const sh = S.people.filter(p => it.shares.includes(p.id)).map(p => p.name);
      return `<li class="item" data-iid="${esc(it.id)}"><div class="row v"><span>${esc(it.name || 'ไม่มีชื่อ')}</span><span class="iprice">${esc(it.price || '0')} บาท</span></div>
        <p class="per">จ่ายโดย ${esc(nameOf(S, it.payer))} · หารกับ ${esc(sh.length === S.people.length && sh.length ? 'ทุกคน' : sh.join(', ') || '—')}</p><p class="per" data-note></p></li>`;
    }
    return `<li class="item" data-iid="${esc(it.id)}">
     <div class="row"><input value="${esc(it.name)}" placeholder="ชื่อรายการ" data-f="name" aria-label="ชื่อรายการ"><input class="iprice" type="text" inputmode="decimal" value="${esc(it.price || '')}" placeholder="บาท" data-f="price" aria-label="ราคา"><button class="x" data-deli aria-label="ลบรายการ">×</button></div>
     <label class="payer">จ่ายโดย<select data-f="payer">${opts(it.payer)}<option value="${POOL}"${it.payer === POOL ? ' selected' : ''}>กองกลาง</option></select></label>
     <div class="chips"><span>หารกับ</span>${S.people.map(p => { const on = it.shares.includes(p.id); return `<button class="chip${on ? ' on' : ''}" data-chip="${esc(p.id)}" aria-pressed="${on}">${esc(p.name)}</button>`; }).join('')}<button class="chip all" data-all>ทุกคน</button></div>
     <p class="per" data-note></p></li>`;
  }).join('') : '<li class="empty">ยังไม่มีรายการ</li>';
}

function calc() {
  const res = last = calculate(S);
  for (const it of S.items) {
    const el = document.querySelector(`[data-iid="${CSS.escape(it.id)}"] [data-note]`), n = res.notes[it.id];
    if (!el || !n) continue;
    if (!n.ok) { el.textContent = n.msg; el.className = 'per warn'; }
    else { el.textContent = `หาร ${n.n} คน · คนละ ${fmt(n.base)}${n.r ? '–' + fmt(n.base + 1) : ''} บาท`; el.className = 'per'; }
  }
  $('#psum').innerHTML = res.got || res.used ? `<span>เก็บมา <b>${fmt(res.got)}</b></span><span>ใช้ไป <b>${fmt(res.used)}</b></span><span class="${res.left < 0 ? 'neg' : ''}">${res.left < 0 ? 'ขาด' : 'เหลือ'} <b>${fmt(Math.abs(res.left))}</b></span>` : '';
  $('#total').textContent = fmt(res.total);
  $('#count').textContent = S.people.length;
  $('#bal').innerHTML = S.people.map(p => { const n = res.net[p.id]; return `<tr><td>${esc(p.name)}</td><td>${fmt(res.paid[p.id])}</td><td>${fmt(res.owe[p.id])}</td><td class="${n > 0 ? 'pos' : n < 0 ? 'neg' : ''}">${n > 0 ? '+' : n < 0 ? '−' : ''}${fmt(Math.abs(n))}</td></tr>`; }).join('');
  rTransfers();
}
function who(t) {
  if (t.from === POOL) return `<b>กองกลาง</b> คืนให้ <b>${esc(nameOf(S, t.to))}</b>`;
  if (t.to === POOL) return `<b>${esc(nameOf(S, t.from))}</b> โอนเข้า <b>กองกลาง</b>`;
  return `<b>${esc(nameOf(S, t.from))}</b> โอนให้ <b>${esc(nameOf(S, t.to))}</b>`;
}
function rTransfers() {
  const tr = last.transfers, n = tr.filter(t => done[t.key]).length;
  $('#tr').innerHTML = tr.length ? tr.map(t => { const d = !!done[t.key]; return `<li class="${d ? 'done' : ''}"><label><input type="checkbox" data-k="${esc(t.key)}"${d ? ' checked' : ''} aria-label="${esc(transferText(S, t))} ${fmt(t.amount)} บาท โอนแล้ว"><span class="who">${who(t)}</span><span class="amt">${fmt(t.amount)} ฿</span></label></li>`; }).join('') : '<li class="empty">ยังไม่มีใครต้องโอน</li>';
  $('#prog').textContent = tr.length ? `โอนแล้ว ${n}/${tr.length}` : '';
}
function all() {
  document.querySelectorAll('[data-edit]').forEach(el => { el.hidden = !canEdit; });
  $('#title').hidden = !canEdit; $('#titleV').hidden = canEdit;
  $('#title').value = S.title || ''; $('#titleV').textContent = S.title || 'ปาร์ตี้';
  document.title = (S.title ? S.title + ' · ' : '') + 'หารค่าปาร์ตี้';
  rPeople(); rPool(); rItems(); calc();
}

/* ---------- saving (owner only) ---------- */
function changed() {
  if (!canEdit) return;
  dirty = true;
  if (conflict) return;
  setSave('ยังไม่บันทึก');
  clearTimeout(saveTimer);
  saveTimer = setTimeout(save, SAVE_DELAY);
}
async function save() {
  if (!dirty || conflict) return;
  if (saving) { saveTimer = setTimeout(save, SAVE_DELAY); return; }
  saving = true; dirty = false; setSave('กำลังบันทึก…');
  try {
    version = await api.saveParty(partyId, editKey, S, version);
    setSave(dirty ? 'ยังไม่บันทึก' : 'บันทึกแล้ว');
  } catch (e) {
    dirty = true;
    // never write over someone else's newer copy: stop and ask for a reload
    if (e.message === 'version_conflict') showConflict('มีการแก้ปาร์ตี้นี้จากที่อื่นหลังจากที่คุณเปิดหน้านี้ ต้องโหลดใหม่ก่อนแก้ต่อ สิ่งที่แก้ไว้ล่าสุดในหน้านี้จะหายไป');
    else { setSave(errText(e) + ' · จะลองบันทึกอีกครั้ง', true); saveTimer = setTimeout(save, 4000); }
  } finally { saving = false; }
}

/* ---------- loading and polling ---------- */
async function load() {
  const p = await api.getParty(partyId);
  if (!p) throw new Error('not_found');
  S = normalise(p.data); done = p.done || {}; version = p.version;
}
async function poll() {
  if (document.hidden || conflict) return;
  try {
    const p = await api.getParty(partyId);
    if (!p) return;
    done = p.done || {};
    if (p.version !== version) {
      if (canEdit && (dirty || saving)) { if (!saving) showConflict('มีการแก้ปาร์ตี้นี้จากที่อื่นระหว่างที่คุณกำลังแก้ ต้องโหลดใหม่ก่อนแก้ต่อ'); return; }
      if (canEdit && document.activeElement && document.activeElement.closest('main,header')) { rTransfers(); return; } // don't yank a field from under the cursor
      S = normalise(p.data); version = p.version; all();
    } else rTransfers();
  } catch (e) { /* the next poll tries again */ }
}

/* ---------- events ---------- */
const cont = el => S.pool.find(x => x.id === el.closest('.prow').dataset.cid);
const item = el => S.items.find(x => x.id === el.closest('.item').dataset.iid);

function bind() {
  $('#addP').addEventListener('submit', e => {
    e.preventDefault(); const v = $('#newP').value.trim(); if (!v) return;
    const id = uid(); S.people.push({ id, name: v });
    S.items.forEach(it => { if (it.shares.length === S.people.length - 1) it.shares.push(id); }); // "everyone" stays everyone
    $('#newP').value = ''; $('#pmsg').textContent = ''; all(); $('#newP').focus(); changed();
  });
  document.addEventListener('input', e => {
    const t = e.target;
    if (!canEdit) return;
    if (t.id === 'title') { S.title = t.value; document.title = (S.title ? S.title + ' · ' : '') + 'หารค่าปาร์ตี้'; changed(); return; }
    if (t.dataset.pid) { const p = S.people.find(x => x.id === t.dataset.pid); if (p) { p.name = t.value; calc(); changed(); } return; }
    if (t.dataset.f === 'name' || t.dataset.f === 'price') { item(t)[t.dataset.f] = t.value; calc(); changed(); }
    if (t.dataset.c === 'amt') { cont(t).amt = t.value; calc(); changed(); }
  });
  document.addEventListener('change', async e => {
    const t = e.target;
    if (t.dataset.k) {               // anyone may tick a transfer
      const k = t.dataset.k, on = t.checked;
      if (on) done[k] = true; else delete done[k];
      rTransfers();
      try { await api.setTransferDone(partyId, k, on); $('#tmsg').textContent = ''; }
      catch (err) { if (on) delete done[k]; else done[k] = true; rTransfers(); $('#tmsg').textContent = 'บันทึกการติ๊กไม่สำเร็จ: ' + errText(err); }
      return;
    }
    if (!canEdit) return;
    if (t.dataset.pid) { rPool(); rItems(); calc(); }
    else if (t.dataset.c === 'pid') { cont(t).pid = t.value; calc(); changed(); }
    else if (t.dataset.f === 'payer') { item(t).payer = t.value; calc(); changed(); }
  });
  document.addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b) return;
    if (b.dataset.copy) { copyText($('#' + b.dataset.copy).value, $('#smsg'), 'คัดลอกลิงก์แล้ว'); return; }
    if (b.id === 'reload') { location.reload(); return; }
    if (b.id === 'copy') { copySummary(); return; }
    if (!canEdit) return;
    if (b.dataset.delp) {
      const id = b.dataset.delp, why = removeBlocker(S, id);
      if (why) { $('#pmsg').textContent = why; return; }
      S.people = S.people.filter(p => p.id !== id); S.items.forEach(it => { it.shares = it.shares.filter(x => x !== id); });
      $('#pmsg').textContent = ''; all(); changed();
    } else if ('delc' in b.dataset) { S.pool = S.pool.filter(x => x !== cont(b)); rPool(); calc(); changed(); }
    else if (b.id === 'addC') {
      if (!S.people.length) { $('#pmsg').textContent = 'เพิ่มคนก่อน แล้วค่อยใส่เงินกองกลาง'; $('#newP').focus(); return; }
      const id = uid(); S.pool.push({ id, pid: S.people[0].id, amt: '' }); rPool(); calc(); changed();
      document.querySelector(`[data-cid="${id}"] input`).focus();
    } else if ('deli' in b.dataset) { S.items = S.items.filter(x => x !== item(b)); rItems(); calc(); changed(); }
    else if (b.dataset.chip) {
      const it = item(b), id = b.dataset.chip;
      it.shares = it.shares.includes(id) ? it.shares.filter(x => x !== id) : S.people.map(p => p.id).filter(x => x === id || it.shares.includes(x));
      rItems(); calc(); changed();
    } else if ('all' in b.dataset) { item(b).shares = S.people.map(p => p.id); rItems(); calc(); changed(); }
    else if (b.id === 'addI') {
      if (!S.people.length) { $('#pmsg').textContent = 'เพิ่มคนก่อน แล้วค่อยเพิ่มรายการ'; $('#newP').focus(); return; }
      const id = uid(); S.items.push({ id, name: '', price: '', payer: S.people[0].id, shares: S.people.map(p => p.id) }); rItems(); calc(); changed();
      document.querySelector(`[data-iid="${id}"] input`).focus();
    } else if (b.id === 'reset') $('#confirm').hidden = false;
    else if (b.id === 'no') $('#confirm').hidden = true;
    else if (b.id === 'yes') { S = blank(); $('#confirm').hidden = true; $('#cmsg').textContent = ''; all(); changed(); $('#newP').focus(); }
  });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) poll(); });
  window.addEventListener('beforeunload', e => { if (canEdit && (dirty || saving)) { e.preventDefault(); e.returnValue = ''; } });
}

function copyText(txt, msgEl, okMsg) {
  const fb = $('#fallback');
  const ok = () => { msgEl.textContent = okMsg; fb.hidden = true; };
  const fail = () => { msgEl.textContent = 'คัดลอกอัตโนมัติไม่ได้ เลือกข้อความด้านล่างแล้วคัดลอกเอง'; fb.value = txt; fb.hidden = false; fb.select(); };
  try { navigator.clipboard.writeText(txt).then(ok, fail); } catch (e) { fail(); }
}
const copySummary = () => copyText(summaryText(S, last, done) + '\n\nดูรายละเอียดและติ๊กว่าโอนแล้ว: ' + viewLink(), $('#cmsg'), 'คัดลอกแล้ว วางในแชทกลุ่มได้เลย');

const viewLink = () => `${location.origin}/party/${partyId}`;
const editLink = () => `${viewLink()}?key=${encodeURIComponent(editKey)}`;

/* ---------- start ---------- */
async function create(data) {
  $('#lmsg').textContent = '';
  document.querySelectorAll('#landing button').forEach(b => { b.disabled = true; });
  try {
    const { id, editKey: key } = await api.createParty(data);
    location.href = `/party/${id}?key=${encodeURIComponent(key)}&new=1`;
  } catch (e) {
    $('#lmsg').textContent = 'สร้างปาร์ตี้ไม่สำเร็จ: ' + errText(e);
    document.querySelectorAll('#landing button').forEach(b => { b.disabled = false; });
  }
}

async function start() {
  try { await api.loadConfig(); }
  catch (e) {
    document.body.innerHTML = '<p style="padding:24px">ยังไม่ได้ตั้งค่า Supabase: คัดลอก <code>party/config.example.js</code> เป็น <code>party/config.js</code> แล้วใส่ค่า</p>';
    return;
  }
  if (!partyId) {
    $('#landing').hidden = false;
    $('#create').onclick = () => create(blank());
    $('#createSample').onclick = () => create(sample());
    return;
  }
  try {
    await load();
    canEdit = !!editKey && await api.checkEditKey(partyId, editKey);
  } catch (e) {
    $('#landing').hidden = false;
    $('#create').onclick = () => create(blank());
    $('#createSample').onclick = () => create(sample());
    $('#lmsg').textContent = errText(e);
    return;
  }
  $('#app').hidden = false;
  $('#mode').textContent = canEdit ? 'โหมดแก้' : 'โหมดดู · ติ๊กว่าโอนแล้วได้';
  if (editKey && !canEdit) setSave('ลิงก์แก้ไม่ถูกต้อง เปิดได้แค่โหมดดู', true);
  else if (canEdit) setSave('บันทึกแล้ว');
  if (canEdit) {
    $('#share').hidden = false;
    $('#viewUrl').value = viewLink(); $('#editUrl').value = editLink();
    if (url.searchParams.get('new')) { url.searchParams.delete('new'); history.replaceState(null, '', url); $('#smsg').textContent = 'สร้างปาร์ตี้แล้ว เก็บลิงก์แก้ไว้ให้ดี ถ้าหายจะแก้ไม่ได้อีก'; }
  }
  bind(); all();
  setInterval(poll, POLL_MS);
}
start();
