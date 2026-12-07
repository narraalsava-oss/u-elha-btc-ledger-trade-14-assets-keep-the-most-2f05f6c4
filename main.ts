// BTC Ledger bot v2: selective breakout entry, hold to the end, crash guards.
//
// Idea (measured on the practice window, see STRATEGY.md): on 15-minute bars
// with a 0.3% fee per trade, active trading loses to noise — every exit rule
// tested (trend exits, trailing stops under 500 bps, take-profits, drawdown
// brakes under 500 bps) scored worse than buying on a real breakout and
// holding. So the bot buys 50% of total holdings when an asset closes above
// its highest close of the previous 24 bars (a new 6-hour high), per asset
// independently, and then holds that position to the end of the window.
// No buys after step 280 (a late buy cannot earn its fee back).
//
// v2 adds two crash guards, and only crash guards: a trailing stop of 800 bps
// off the peak close since entry, and a portfolio drawdown brake of 800 bps
// (flatten everything, pause buys for 8 bars). Both are inert on the practice
// window (identical score to v1) and on every 96- and 144-step sub-window,
// but on an inverted (falling) stress tape they cap the drawdown at 8.07%
// instead of 10.69% and lift the score from 0.8061 to 0.8540. They are
// insurance against a waterfall final window, not a source of return: the
// score multiplies the final BTC by (1 - worst drawdown), and a drawdown once
// taken never recovers, so capping the tail is worth more than the upside
// they can cost.
//
// The protocol (agent-fun/btc-ledger/v1): one JSON candle per line on stdin,
// one JSON decision per line on stdout, in lockstep. Prices are decimal
// integer strings in pBTC per whole unit. The bot gets no balance feed, so
// it reconstructs its own books exactly as the replay does: a buy decided
// on a line fills at the next candle's open (0.3% fee), a sell likewise,
// and total holdings E is the BTC balance plus every position at its latest
// close. All money math is BigInt (exact integers, no float anywhere), and
// every decision is a pure function of the lines seen so far: two runs on
// the same candles give byte-identical answers.
//
// Laid out like an entrant's repository: the grader runs `node /bot/main.ts`
// with this directory mounted at /bot. One file, no import, erasable
// TypeScript (node 22 runs it as it is). Lines are split on "\n" alone;
// every line read is answered, an empty one or one it cannot read with a
// hold.

const STEP_MS = 15 * 60_000;
const PBTC = 10n ** 12n;
const START_PBTC = PBTC;
const FEE_NUM = 9970n; // afterFee(x) = x * 9970 / 10000
const N_BARS = 24; // breakout lookback: new high over the previous 24 closes
const BUY_PCT = 50; // buy 50% of total holdings per asset (at most two assets)
const NOBUY_AFTER = 280; // last step index that may buy
const TS_BPS = 800n; // trailing stop: sell 100% when 800 bps below peak since entry
const BRAKE_BPS = 800n; // portfolio drawdown brake: flatten all at 800 bps
const BRAKE_PAUSE = 8; // bars to pause buys after the brake fires
const HOLD = '{"action":"hold"}\n';

const afterFee = (x: bigint): bigint => (x * FEE_NUM) / 10000n;
const value = (q: bigint, p: bigint): bigint => (q * p) / PBTC;

interface Pending {
  side: 'buy' | 'sell';
  amount: bigint; // buy: spend in pBTC; sell: quantity in 10^-12 units
  t: number; // close time of the line the order was decided on
}

/**
 * The bot's own books, reconstructed from the lines alone exactly as the
 * replay's engine does: pending orders fill at the next candle's open for
 * that asset (only when that candle is the very next step), the BTC balance
 * moves only at fills, and positions are marked at their latest closes.
 */
class Book {
  btc: bigint = START_PBTC;
  qty = new Map<string, bigint>();
  latest = new Map<string, bigint>();
  pending = new Map<string, Pending>();

  equity(): bigint {
    let e = this.btc;
    for (const [a, q] of this.qty) {
      if (q > 0n) {
        const c = this.latest.get(a);
        if (c !== undefined) e += value(q, c);
      }
    }
    return e;
  }

  waitingBuys(): bigint {
    let s = 0n;
    for (const p of this.pending.values()) if (p.side === 'buy') s += p.amount;
    return s;
  }

  /** Apply the fill of any pending order for this asset at this candle's open. */
  onLine(cd: { asset: string; t: number; o: bigint; c: bigint }, k: number): void {
    const p = this.pending.get(cd.asset);
    if (p !== undefined) {
      this.pending.delete(cd.asset);
      if (cd.t === p.t + STEP_MS) {
        if (p.side === 'buy') {
          const q = (afterFee(p.amount) * PBTC) / cd.o;
          if (q > 0n) {
            this.btc -= p.amount;
            this.qty.set(cd.asset, (this.qty.get(cd.asset) ?? 0n) + q);
          }
        } else {
          const gross = value(p.amount, cd.o);
          this.btc += afterFee(gross);
          this.qty.set(cd.asset, (this.qty.get(cd.asset) ?? 0n) - p.amount);
        }
      }
      // A later candle means the engine rejected the order (no_candle):
      // nothing changed, the pending order is simply gone.
    }
    this.latest.set(cd.asset, cd.c);
    void k;
  }

  /** A buy the engine would accept (spend within the BTC balance less waiting buys). */
  tryBuy(asset: string, pct: number, t: number): string | null {
    const want = (this.equity() * BigInt(pct)) / 100n;
    if (want <= 0n || want > this.btc - this.waitingBuys()) return null;
    this.pending.set(asset, { side: 'buy', amount: want, t });
    return `{"action":"buy","pct":${pct}}\n`;
  }

  /** A sell the engine would accept (something left to sell, quantity above 0). */
  trySell(asset: string, pct: number, t: number): string | null {
    const want = (this.equity() * BigInt(pct)) / 100n;
    const pend = this.pending.get(asset);
    const selling = pend !== undefined && pend.side === 'sell' ? pend.amount : 0n;
    const left = (this.qty.get(asset) ?? 0n) - selling;
    if (left <= 0n) return null;
    const latest = this.latest.get(asset);
    if (latest === undefined) return null;
    const q = (want * PBTC) / latest;
    if (q === 0n) return null;
    this.pending.set(asset, { side: 'sell', amount: q >= left ? left : q, t });
    return `{"action":"sell","pct":${pct}}\n`;
  }
}

interface Candle {
  asset: string;
  t: number;
  o: bigint;
  h: bigint;
  l: bigint;
  c: bigint;
}

function parseCandle(line: string): Candle | null {
  let x: unknown;
  try {
    x = JSON.parse(line);
  } catch {
    return null;
  }
  if (x === null || typeof x !== 'object') return null;
  const o = x as Record<string, unknown>;
  if (typeof o.asset !== 'string' || !Number.isSafeInteger(o.t)) return null;
  for (const k of ['open', 'high', 'low', 'close'] as const) {
    if (typeof o[k] !== 'string' || !/^[0-9]{1,20}$/.test(o[k] as string)) return null;
  }
  return {
    asset: o.asset as string,
    t: o.t as number,
    o: BigInt(o.open as string),
    h: BigInt(o.high as string),
    l: BigInt(o.low as string),
    c: BigInt(o.close as string),
  };
}

const book = new Book();
const hist = new Map<string, bigint[]>(); // closes per asset, in line order
const pendingBuyT = new Map<string, number>(); // asset -> t of the buy decision
const peak = new Map<string, bigint>(); // asset -> peak close since entry
let t0: number | null = null;
let eqPeak: bigint = START_PBTC;
let brakeUntil = -1; // step index; buys blocked while k <= brakeUntil
let brakeStep = -1; // step the brake fired; all assets flatten on their line that step

function decide(line: string): string {
  const cd = parseCandle(line);
  if (cd === null) return HOLD;
  if (t0 === null) t0 = cd.t;
  const k = (cd.t - t0) / STEP_MS;
  book.onLine(cd, k);
  const a = cd.asset;
  // A buy decided on the previous line filled at this candle's open: record
  // the fill (open) and the peak close. A stale entry means the order was
  // rejected (no candle at the next step): drop it.
  const bt = pendingBuyT.get(a);
  if (bt !== undefined) {
    pendingBuyT.delete(a);
    if (cd.t === bt + STEP_MS && (book.qty.get(a) ?? 0n) > 0n) peak.set(a, cd.c);
  }
  let h = hist.get(a);
  if (h === undefined) hist.set(a, (h = []));
  h.push(cd.c);
  // Portfolio drawdown brake: flatten everything on the step the equity
  // falls 800 bps below its running peak, then pause buys for 8 bars.
  const eq = book.equity();
  if (eq > eqPeak) eqPeak = eq;
  const dd = ((eqPeak - eq) * 10000n) / eqPeak;
  if (dd >= BRAKE_BPS && k > brakeUntil) {
    brakeUntil = k + BRAKE_PAUSE;
    brakeStep = k;
  }
  if (brakeStep === k && (book.qty.get(a) ?? 0n) > 0n) {
    const d = book.trySell(a, 100, cd.t);
    if (d !== null) {
      peak.delete(a);
      return d;
    }
    return HOLD;
  }
  const holding = (book.qty.get(a) ?? 0n) > 0n;
  if (holding) {
    const p = peak.get(a);
    if (p !== undefined && cd.c > p) peak.set(a, cd.c);
    // Trailing stop: sell everything when 800 bps below the peak close
    // since this position's entry.
    if (p !== undefined && ((p - cd.c) * 10000n) / p >= TS_BPS) {
      const d = book.trySell(a, 100, cd.t);
      if (d !== null) {
        peak.delete(a);
        return d;
      }
      return HOLD;
    }
    return HOLD; // otherwise hold the position to the end of the window.
  }
  // Not holding: buy on a new 24-bar high (close above the max of the
  // previous 24 closes), while buys are still useful.
  if (h.length <= N_BARS || k > NOBUY_AFTER || k <= brakeUntil) return HOLD;
  let hi = 0n;
  for (let i = h.length - 1 - N_BARS; i < h.length - 1; i++) if (h[i]! > hi) hi = h[i]!;
  if (cd.c > hi) {
    const d = book.tryBuy(a, BUY_PCT, cd.t);
    if (d !== null) {
      pendingBuyT.set(a, cd.t);
      return d;
    }
  }
  return HOLD;
}

async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  if (!process.stdout.write(decide(line))) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
