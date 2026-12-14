// node --test party/calc.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { calculate, toSatang, fmt, settle, summaryText, removeBlocker, transferKey, POOL } from './calc.js';

const ppl = names => names.map(n => ({ id: n, name: n }));
const item = (name, price, payer, shares) => ({ id: name, name, price: String(price), payer, shares });
const pairs = res => res.transfers.map(t => `${t.from}>${t.to} ${t.amount}`);
const sumNet = res => Object.values(res.net).reduce((a, b) => a + b, 0);

test('case 1: four friends, no kitty', () => {
  const A = ['A', 'B', 'C', 'D'];
  const res = calculate({ people: ppl(A), pool: [], items: [
    item('ชุดหมูกระทะ', 1200, 'A', A),
    item('เบียร์', 540, 'B', ['A', 'B', 'D']),
    item('น้ำแข็งโซดา', 120, 'C', A)] });
  assert.equal(res.total, 186000);
  assert.deepEqual(pairs(res), ['D>A 51000', 'C>A 18000', 'C>B 3000']);
  assert.equal(sumNet(res), 0);
});

test('case 2: pool villa, kitty spent on food, uneven sharers', () => {
  const P = ['กัน', 'บอม', 'ฝน', 'เจ', 'มิ้นท์', 'ต้น'];
  const s = {
    people: ppl(P),
    items: [
      item('วิลล่า', 9000, 'กัน', P),
      item('หมูกระทะ', 2400, POOL, P),
      item('น้ำแข็งขนม', 450, POOL, P),
      item('เหล้า', 1800, 'บอม', ['กัน', 'บอม', 'เจ', 'ต้น']),
      item('รถกัน', 900, 'กัน', ['กัน', 'บอม', 'เจ']),
      item('รถต้น', 1000, 'ต้น', ['ฝน', 'มิ้นท์', 'ต้น']),
      item('มัดจำส่วนที่ถูกหัก', 500, 'กัน', P)],
    pool: [{ id: 'c1', pid: 'กัน', amt: '1000' }, { id: 'c2', pid: 'บอม', amt: '1000' }, { id: 'c3', pid: 'เจ', amt: '1000' }],
  };
  const res = calculate(s);
  assert.equal(res.total, 1605000);
  assert.equal(res.got, 300000);
  assert.equal(res.used, 285000);
  assert.equal(res.left, 15000);
  assert.deepEqual(P.map(p => res.owe[p]), [280834, 280834, 239167, 280833, 239166, 284166]);
  assert.deepEqual([...P, POOL].map(p => res.net[p]), [859166, -834, -239167, -180833, -239166, -184166, -15000]);
  assert.ok(res.transfers.length > 0);
  assert.ok(res.transfers.every(t => t.to === 'กัน'), 'every transfer goes to กัน');
  assert.equal(res.transfers.reduce((a, t) => a + t.amount, 0), 859166);
  assert.equal(sumNet(res), 0);
  const kitty = res.transfers.find(t => t.from === POOL);
  assert.equal(kitty.amount, 15000);
  assert.match(summaryText(s, res), /กองกลาง คืนให้ กัน 150 บาท/);
});

test('leftover satang go one each to the first sharers in roster order, not click order', () => {
  const res = calculate({ people: ppl(['X', 'Y', 'Z']), pool: [],
    items: [item('a', '1.00', 'X', ['Z', 'Y', 'X'])] });
  assert.deepEqual([res.owe.X, res.owe.Y, res.owe.Z], [34, 33, 33]);
  assert.deepEqual(res.notes.a, { ok: true, n: 3, base: 33, r: 1 });
});

test('kitty is a participant: money in, spend from it, shortfall when overspent', () => {
  const res = calculate({ people: ppl(['A', 'B']), items: [item('ของ', 300, POOL, ['A', 'B'])],
    pool: [{ id: 'c', pid: 'A', amt: '200' }] });
  assert.equal(res.got, 20000);
  assert.equal(res.used, 30000);
  assert.equal(res.left, -10000);
  assert.equal(res.net[POOL], 10000);
  // A +50, B −150, kitty +100: B tops up the kitty and pays A back
  assert.deepEqual(pairs(res), ['B>pool 10000', 'B>A 5000']);
  assert.equal(sumNet(res), 0);
});

test('incomplete items are left out with a reason', () => {
  const res = calculate({ people: ppl(['A']), pool: [], items: [
    item('no price', '', 'A', ['A']),
    item('bad price', '1.234', 'A', ['A']),
    item('no sharers', 10, 'A', []),
    item('no payer', 10, 'ghost', ['A'])] });
  assert.equal(res.total, 0);
  assert.equal(res.notes['no price'].msg, 'ยังไม่ใส่ราคา');
  assert.match(res.notes['bad price'].msg, /ทศนิยม/);
  assert.match(res.notes['no sharers'].msg, /คนหาร/);
  assert.match(res.notes['no payer'].msg, /คนจ่าย/);
});

test('baht text parses to integer satang without floats', () => {
  assert.equal(toSatang('0.1'), 10);
  assert.equal(toSatang('0.29'), 29);
  assert.equal(toSatang('1,200.5'), 120050);
  assert.equal(toSatang(' 7 '), 700);
  for (const bad of ['', '-5', 'abc', '1.234', '1e3', '.5']) assert.equal(toSatang(bad), null, bad);
  // a thousand items of 0.10 add to exactly 100 baht
  const res = calculate({ people: ppl(['A']), pool: [],
    items: Array.from({ length: 1000 }, (_, i) => ({ id: 'i' + i, name: '', price: '0.10', payer: 'A', shares: ['A'] })) });
  assert.equal(res.total, 10000);
});

test('fmt shows satang only when there are some', () => {
  assert.equal(fmt(120000), '1,200');
  assert.equal(fmt(120050), '1,200.50');
  assert.equal(fmt(-834), '-8.34');
});

test('settle pairs largest debtor with largest creditor and keeps keys stable', () => {
  const t = settle([{ id: 'a', v: 500 }, { id: 'b', v: -300 }, { id: 'c', v: -200 }]);
  assert.deepEqual(t.map(x => [x.from, x.to, x.amount]), [['b', 'a', 300], ['c', 'a', 200]]);
  assert.equal(t[0].key, transferKey({ from: 'b', to: 'a', amount: 300 }));
  assert.equal(t[0].key, 'b>a:300');
});

test('a payer or a kitty contributor cannot be removed', () => {
  const s = { people: ppl(['A', 'B', 'C']), items: [item('x', 10, 'A', ['A', 'B'])], pool: [{ id: 'c', pid: 'B', amt: '5' }] };
  assert.match(removeBlocker(s, 'A'), /เป็นคนจ่าย “x”/);
  assert.match(removeBlocker(s, 'B'), /เงินกองกลาง/);
  assert.equal(removeBlocker(s, 'C'), '');
});
