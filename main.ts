import { createInterface } from "node:readline";

const hist = new Map();
const meta = new Map();
let warmup = 24;
let orderNo = 0;
let peakEquity = 0;

function ema(vals, span) {
  const a = 2 / (span + 1);
  let e = vals[0];
  for (let i = 1; i < vals.length; i++) e += (vals[i] - e) * a;
  return e;
}

function scoreOf(closes) {
  const n = closes.length;
  if (n < 25) return -99;
  const rets = [];
  for (let i = Math.max(1, n - 24); i < n; i++) rets.push(Math.log(closes[i] / closes[i - 1]));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const vol = Math.max(0.002, Math.sqrt(rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rets.length));
  let mom = 0;
  for (const k of [6, 12, 24]) mom += Math.log(closes[n - 1] / closes[n - 1 - k]) / Math.sqrt(k);
  mom /= 3;
  const tail = closes.slice(-40);
  const trend = Math.log(ema(tail, 6) / ema(tail, 18));
  return { score: (mom + trend) / vol, vol };
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === "hello") {
    warmup = msg.warmup_bars || 24;
    for (const s of msg.symbols) { meta.set(s.symbol, s); hist.set(s.symbol, []); }
    return;
  }
  if (msg.type !== "batch") return;
  const price = new Map();
  for (const b of msg.bars) {
    const m = meta.get(b.symbol);
    const p = Number(b.c) / 10 ** (m ? m.price_scale : 9);
    price.set(b.symbol, p);
    if (!hist.has(b.symbol)) hist.set(b.symbol, []);
    hist.get(b.symbol).push(p);
  }
  const orders = [];
  const seq = msg.seq;
  const equity = Number(msg.account.equity_quote_units) / 1e6;
  const cash = Number(msg.account.cash_quote_units) / 1e6;
  const pos = new Map();
  for (const p of msg.account.positions) pos.set(p.symbol, p);

  if (seq >= warmup && equity > 0) {
    const info = new Map();
    for (const [sym, closes] of hist) info.set(sym, scoreOf(closes));
    const ranked = [...info.keys()].sort((a, b) => info.get(b).score - info.get(a).score);
    const scores = ranked.map((s) => info.get(s).score).sort((a, b) => a - b);
    const median = scores[Math.floor(scores.length / 2)] || 0;
    const rebalance = (seq - warmup) % 6 === 0;
    const target = new Map();
    if (rebalance) {
      const sel = ranked.slice(0, 4).filter((s) => info.get(s).score > 0.15);
      peakEquity = Math.max(peakEquity, equity);
      const dd = peakEquity > 0 ? 1 - equity / peakEquity : 0;
      const brake = dd > 0.12 ? 0.4 : dd > 0.07 ? 0.7 : 1;
      const gross = sel.length ? brake * Math.min(1, Math.max(0.25, 0.35 + 0.25 * median)) : 0;
      let tot = 0;
      for (const s of sel) tot += 1 / info.get(s).vol;
      for (const sym of ranked) {
        target.set(sym, sel.includes(sym) ? Math.min(0.24, gross * (1 / info.get(sym).vol) / tot) : 0);
      }
    } else {
      for (const sym of ranked) {
        const p = pos.get(sym);
        const cur = p ? (Number(p.qty) / 10 ** meta.get(sym).qty_scale) * price.get(sym) : 0;
        target.set(sym, info.get(sym).score < -1.5 ? 0 : cur / equity);
      }
    }
    const sells = [];
    const buys = [];
    for (const sym of ranked) {
      const p = pos.get(sym);
      const qty = p ? Number(p.qty) / 10 ** meta.get(sym).qty_scale : 0;
      const cur = qty * price.get(sym);
      const delta = target.get(sym) * equity - cur;
      if (Math.abs(delta) < Math.max(10, 0.04 * equity)) continue;
      if (delta < 0 && qty > 0) {
        const sellQty = Math.min(qty, -delta / price.get(sym));
        const raw = Math.floor(sellQty * 10 ** meta.get(sym).qty_scale);
        if (raw > 0) sells.push({ side: "sell", client_id: "o" + (++orderNo), symbol: sym, qty: String(raw), max_slippage_bps: 100 });
      } else if (delta > 0) {
        buys.push({ sym, delta });
      }
    }
    let budget = cash * 0.98;
    for (const b of buys) {
      const spend = Math.min(b.delta, budget);
      if (spend < 10) continue;
      budget -= spend;
      sells.push({ side: "buy", client_id: "o" + (++orderNo), symbol: b.sym, notional_quote_units: String(Math.floor(spend * 1e6)), max_slippage_bps: 100 });
    }
    orders.push(...sells.slice(0, 16));
  }
  process.stdout.write(JSON.stringify({ type: "reply", seq, orders }) + "\n");
});
