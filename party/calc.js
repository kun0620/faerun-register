// Party bill split: pure functions only, no DOM and no storage.
// Every amount is an integer number of satang. Floats never hold a running total.
//
// state = {
//   title: string,
//   people: [{ id, name }],                          // order matters: leftover satang go to the first sharers
//   items:  [{ id, name, price, payer, shares }],    // price is the text typed in baht; payer is a person id or 'pool'
//   pool:   [{ id, pid, amt }],                      // money a person put into the kitty, amt in baht text
// }

export const POOL = 'pool';

/* Baht text to satang without passing through a float: "1,200.5" -> 120050.
   Returns null for empty, negative, malformed, or more than two decimals. */
export function toSatang(text) {
  const s = String(text ?? '').trim().replace(/,/g, '');
  const m = /^(\d+)(?:\.(\d{0,2}))?$/.exec(s);
  if (!m) return null;
  return Number(m[1]) * 100 + Number((m[2] || '').padEnd(2, '0'));
}

/* Satang to baht for display: 120050 -> "1,200.50", 120000 -> "1,200". */
export function fmt(satang) {
  const neg = satang < 0, v = Math.abs(satang);
  const baht = Math.floor(v / 100).toLocaleString('en-US'), st = v % 100;
  return (neg ? '-' : '') + baht + (st ? '.' + String(st).padStart(2, '0') : '');
}

/* Why an item is left out of the sums, or '' when it counts. */
function itemProblem(it, price, sharers, known) {
  if (price === null && String(it.price ?? '').trim() !== '') return 'ราคาต้องเป็นตัวเลข ทศนิยมไม่เกิน 2 ตำแหน่ง';
  if (!price) return 'ยังไม่ใส่ราคา';
  if (!sharers.length) return 'ยังไม่ได้เลือกคนหาร รายการนี้ยังไม่ถูกนับ';
  if (!(it.payer === POOL || known.has(it.payer))) return 'ยังไม่เลือกคนจ่าย';
  return '';
}

export function calculate(state) {
  const people = state.people || [];
  const known = new Set(people.map(p => p.id));
  const paid = { [POOL]: 0 }, owe = { [POOL]: 0 };
  people.forEach(p => { paid[p.id] = 0; owe[p.id] = 0; });

  // The kitty is a participant whose share is always zero.
  let got = 0;
  for (const c of state.pool || []) {
    const v = toSatang(c.amt);
    if (!v || !known.has(c.pid)) continue;
    got += v; paid[c.pid] += v; paid[POOL] -= v;
  }

  let total = 0;
  const notes = {};
  for (const it of state.items || []) {
    const price = toSatang(it.price);
    const chosen = new Set(it.shares || []);
    const sharers = people.filter(p => chosen.has(p.id)).map(p => p.id); // roster order, not click order
    const bad = itemProblem(it, price, sharers, known);
    if (bad) { notes[it.id] = { ok: false, msg: bad }; continue; }
    total += price; paid[it.payer] += price;
    const base = Math.floor(price / sharers.length), r = price - base * sharers.length;
    sharers.forEach((id, i) => { owe[id] += base + (i < r ? 1 : 0); });
    notes[it.id] = { ok: true, n: sharers.length, base, r };
  }

  const used = paid[POOL] + got, left = got - used;
  const net = {};
  people.forEach(p => { net[p.id] = paid[p.id] - owe[p.id]; });
  net[POOL] = paid[POOL];

  const order = [...people.map(p => p.id), POOL];
  const transfers = settle(order.map(id => ({ id, v: net[id] })));
  return { total, paid, owe, net, got, used, left, transfers, notes };
}

/* Greedy: largest debtor pays largest creditor until both sides are empty.
   Ties keep roster order (Array.prototype.sort is stable). */
export function settle(balances) {
  const cr = balances.filter(x => x.v > 0).map(x => ({ ...x })).sort((a, b) => b.v - a.v);
  const db = balances.filter(x => x.v < 0).map(x => ({ id: x.id, v: -x.v })).sort((a, b) => b.v - a.v);
  const out = [];
  let i = 0, j = 0;
  while (i < db.length && j < cr.length) {
    const amount = Math.min(db[i].v, cr[j].v);
    const t = { from: db[i].id, to: cr[j].id, amount };
    t.key = transferKey(t);
    out.push(t);
    db[i].v -= amount; cr[j].v -= amount;
    if (!db[i].v) i++;
    if (!cr[j].v) j++;
  }
  return out;
}

/* The amount is part of the key, so a tick on a transfer that has since changed no longer applies. */
export const transferKey = t => `${t.from}>${t.to}:${t.amount}`;

export function nameOf(state, id) {
  if (id === POOL) return 'กองกลาง';
  const p = (state.people || []).find(x => x.id === id);
  return p ? p.name : '?';
}

export function transferText(state, t) {
  if (t.from === POOL) return `กองกลาง คืนให้ ${nameOf(state, t.to)}`;
  if (t.to === POOL) return `${nameOf(state, t.from)} โอนเข้ากองกลาง`;
  return `${nameOf(state, t.from)} → ${nameOf(state, t.to)}`;
}

/* The text pasted into the group chat. done maps transfer keys to true. */
export function summaryText(state, res, done = {}) {
  const lines = [state.title || 'ปาร์ตี้', `ยอดรวม ${fmt(res.total)} บาท (${state.people.length} คน)`];
  if (res.got || res.used) lines.push(`กองกลาง: เก็บมา ${fmt(res.got)} ใช้ไป ${fmt(res.used)} ${res.left < 0 ? 'ขาด' : 'เหลือ'} ${fmt(Math.abs(res.left))}`);
  lines.push('', 'ใครโอนให้ใคร:');
  if (res.transfers.length) res.transfers.forEach(t => lines.push(`- ${transferText(state, t)} ${fmt(t.amount)} บาท${done[t.key] ? ' ✓ โอนแล้ว' : ''}`));
  else lines.push('- ไม่มีใครต้องโอน');
  lines.push('', 'รายละเอียด:');
  state.people.forEach(p => lines.push(`- ${p.name}: จ่ายไป ${fmt(res.paid[p.id])} / ส่วนของตัวเอง ${fmt(res.owe[p.id])}`));
  return lines.join('\n');
}

/* A person who paid for an item or still has money in the kitty cannot be removed. */
export function removeBlocker(state, id) {
  const name = nameOf(state, id);
  if ((state.pool || []).some(c => c.pid === id)) return `ลบ ${name} ไม่ได้ เพราะมีเงินกองกลางของคนนี้อยู่ ลบหรือเปลี่ยนคนใส่เงินก่อน`;
  const paidFor = (state.items || []).filter(it => it.payer === id);
  if (paidFor.length) return `ลบ ${name} ไม่ได้ เพราะเป็นคนจ่าย “${paidFor.map(x => x.name || 'ไม่มีชื่อ').join('”, “')}” เปลี่ยนคนจ่ายก่อน`;
  return '';
}
