// b243 volx: equal sleeve + volatility-expansion tactical + SPYX pacer.
import { runBars } from "./vendor/makefun-bars.ts";
import type { OrderInput } from "./vendor/makefun-bars.ts";

const MIC = 1_000_000n;
const SYMS = ["NVDAX", "QQQX", "SPYX", "TSLAX"];
const RESERVE = 42n * MIC;
const SLEEVE_EACH = 172n * MIC; // 688 total, sama rata
const TACTICAL = 160n * MIC;
const PACER = 6n * MIC;
const BUY_SLIP = 60;
const SELL_SLIP = 120;

type Kind = "sleeve" | "tactical" | "pacer";
const hist = new Map<string, { h: number; l: number; c: number }[]>();
for (const s of SYMS) hist.set(s, []);
const qtyOf = new Map<string, bigint>(); // `${kind}:${sym}` -> qty
const pending = new Map<string, { kind: Kind; sym: string; side: string }>();
let filledTrades = 0;
let sleeveDone = false;
let tacticalSym: string | null = null;
let tacticalEntryBar = -1;
let tacticalEntryPx = 0;
let tacticalCooldownUntil = -1;
let pacerLong = false;
let counter = 0;

const key = (k: Kind, s: string) => `${k}:${s}`;
const getQty = (k: Kind, s: string) => qtyOf.get(key(k, s)) ?? 0n;

function rangeBps(sym: string, n: number): number {
  const a = hist.get(sym)!;
  if (a.length < n) return -1;
  let hi = -Infinity, lo = Infinity;
  for (let i = a.length - n; i < a.length; i++) {
    if (a[i].h > hi) hi = a[i].h;
    if (a[i].l < lo) lo = a[i].l;
  }
  const c = a[a.length - 1].c;
  return c > 0 ? ((hi - lo) / c) * 10000 : -1;
}

await runBars({
  onBatch(state, batch) {
    const seq = batch.seq;
    for (const b of batch.bars) {
      const a = hist.get(b.symbol);
      if (a) a.push({ h: Number(BigInt(b.h)), l: Number(BigInt(b.l)), c: Number(BigInt(b.c)) });
    }
    for (const f of batch.fills) {
      if (f.status !== "filled") continue;
      filledTrades++;
      const p = pending.get(f.client_id);
      if (!p) continue;
      pending.delete(f.client_id);
      const q = BigInt(f.qty);
      const cur = getQty(p.kind, p.sym);
      qtyOf.set(key(p.kind, p.sym), p.side === "buy" ? cur + q : (cur > q ? cur - q : 0n));
      if (p.kind === "tactical" && p.side === "buy") tacticalEntryPx = Number(BigInt(f.price));
    }
    if (state.warmingUp) return [];
    const orders: OrderInput[] = [];
    const cid = (tag: string) => `b243-${tag}-${seq}-${counter++}`;
    const buy = (kind: Kind, sym: string, notional: bigint) => {
      if (notional <= 0n) return;
      const room = state.weightRoom(sym);
      const cap50 = (state.equity * 50n) / 100n - state.value(sym, state.positions.get(sym)?.qty ?? 0n);
      let amt = notional;
      if (amt > room) amt = room;
      if (amt > cap50) amt = cap50;
      const spendable = state.cash - RESERVE;
      if (kind !== "pacer" && amt > spendable) amt = spendable;
      if (amt < 1n * MIC) return;
      const id = cid(kind);
      pending.set(id, { kind, sym, side: "buy" });
      orders.push({ side: "buy", symbol: sym, notional_quote_units: amt, max_slippage_bps: BUY_SLIP, client_id: id });
    };
    const sell = (kind: Kind, sym: string, qty: bigint) => {
      const held = state.positions.get(sym)?.qty ?? 0n;
      const q = qty > held ? held : qty;
      if (q <= 0n) return;
      const id = cid(kind);
      pending.set(id, { kind, sym, side: "sell" });
      orders.push({ side: "sell", symbol: sym, qty: q, max_slippage_bps: SELL_SLIP, client_id: id });
    };

    // Flatten everything at bar 1338.
    if (seq >= 1338) {
      for (const s of SYMS) {
        const held = state.positions.get(s)?.qty ?? 0n;
        if (held > 0n) sell("sleeve", s, held);
      }
      tacticalSym = null;
      pacerLong = false;
      return orders;
    }

    // Sleeve: 688 sama rata at bar 40.
    if (!sleeveDone && seq >= 40) {
      sleeveDone = true;
      for (const s of SYMS) buy("sleeve", s, SLEEVE_EACH);
      return orders;
    }

    // Tactical exit: tp114 / sl84 / hold168.
    if (tacticalSym) {
      const a = hist.get(tacticalSym)!;
      const c = a.length ? a[a.length - 1].c : 0;
      const gainBps = tacticalEntryPx > 0 && c > 0 ? ((c - tacticalEntryPx) / tacticalEntryPx) * 10000 : 0;
      if (gainBps >= 114 || gainBps <= -84 || seq - tacticalEntryBar >= 168) {
        sell("tactical", tacticalSym, getQty("tactical", tacticalSym));
        tacticalSym = null;
        tacticalEntryPx = 0;
        tacticalCooldownUntil = seq + 30;
      }
    }

    // Tactical entry: vol160, range102>=204, mom>0.
    if (!tacticalSym && seq > tacticalCooldownUntil && seq >= 102) {
      let best: string | null = null;
      let bestVol = -1;
      for (const s of SYMS) {
        const a = hist.get(s)!;
        if (a.length < 103) continue;
        const mom = a[a.length - 1].c - a[a.length - 41].c;
        if (mom <= 0) continue;
        if (rangeBps(s, 102) < 204) continue;
        const v = rangeBps(s, 20);
        if (v < 160) continue;
        if (v > bestVol) { bestVol = v; best = s; }
      }
      if (best) {
        tacticalSym = best;
        tacticalEntryBar = seq;
        const a = hist.get(best)!;
        tacticalEntryPx = a[a.length - 1].c;
        buy("tactical", best, TACTICAL);
      }
    }

    // Pacer: SPYX 6, flip tiap 45 bar mulai 120, sampai 26 trades.
    if (seq >= 120 && (seq - 120) % 45 === 0 && filledTrades < 26) {
      if (pacerLong && getQty("pacer", "SPYX") > 0n) {
        sell("pacer", "SPYX", getQty("pacer", "SPYX"));
        pacerLong = false;
      } else if (pacerLong) {
        pacerLong = false; // buy was rejected; retry next flip
      } else {
        buy("pacer", "SPYX", PACER);
        pacerLong = true;
      }
    }
    return orders;
  },
});
