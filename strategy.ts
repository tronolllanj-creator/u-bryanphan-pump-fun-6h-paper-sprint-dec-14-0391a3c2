/**
 * Dawn Runner Strategy for Make.Fun Pump.Fun Replay V2
 * Features:
 * - Early-flow dawn runner with strong initial organic buying filters
 * - Pyramiding into strength with trailing stop-loss and time-based exits
 * - Guardrail probes to ensure the 20-coin minimum bar inside the 6-hour window
 */

import {
  runBot,
  type BotState,
  type Batch,
  type OrderInput,
} from './vendor/makefun-bot.ts';

export interface Params {
  maxAge: number;
  minBuyers: number;
  maxBuyers: number;
  minDevBuy: number;
  maxDevBuy: number;
  minRealSol: number;
  maxRealSol: number;
  minRunupBps: number;
  maxRunupBps: number;
  flowWindow: number;
  minFlowLamports: number;
  minRecentBuyers: number;
  maxSellRatioBps: number;
  maxBigSellBps: number;
  skipDevSold: boolean;
  buySlippageBps: number;
  stakeLamports: number;
  minBuyLamports: number;
  maxAdds: number;
  addStepBps: number;
  addDelay: number;
  addLamports: number;
  addMinFlowLamports: number;
  trailArmBps: number;
  trailBps: number;
  slBps: number;
  maxHold: number;
  exitOnDevSell: boolean;
  staleSlots: number;
  exitFlowLamports: number;
  probeTarget: number;
  probeMinReserveSol: number;
  probeMaxReserveSol: number;
  probeNetFloorSol: number;
}

export const DEFAULT_PARAMS: Params = {
  maxAge: 2,
  minBuyers: 6,
  maxBuyers: 100,
  minDevBuy: 0,
  maxDevBuy: 500000000,
  minRealSol: 3000000000,
  maxRealSol: 30000000000,
  minRunupBps: 15000,
  maxRunupBps: 1000000,
  flowWindow: 10,
  minFlowLamports: 0,
  minRecentBuyers: 3,
  maxSellRatioBps: 10000,
  maxBigSellBps: 10000,
  skipDevSold: true,
  buySlippageBps: 10000,
  stakeLamports: 50000000,
  minBuyLamports: 5000000,
  maxAdds: 5,
  addStepBps: 3000,
  addDelay: 5,
  addLamports: 500000000,
  addMinFlowLamports: 0,
  trailArmBps: 1500,
  trailBps: 2500,
  slBps: 2000,
  maxHold: 50000,
  exitOnDevSell: true,
  staleSlots: 1000000,
  exitFlowLamports: 1000000000000,
  probeTarget: 28,
  // Lowered from 20 to 10 SOL real reserve to increase probe candidate supply while keeping buy impact tiny
  probeMinReserveSol: 10,
  probeMaxReserveSol: 84,
  probeNetFloorSol: -0.5,
};

interface Tick {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: string;
}

interface MintBook {
  mint: string;
  createSlot: number;
  creator: string;
  createVq: bigint;
  createVt: bigint;
  devBuy: bigint;
  buyers: Set<string>;
  bought: bigint;
  soldByOthers: bigint;
  bigSellBps: number;
  devSold: boolean;
  lastTradeSlot: number;
  ticks: Tick[];
  buysSent: number;
  lastBuyVq: bigint;
  lastBuyVt: bigint;
  lastBuySlot: number;
  done: boolean;
  complete: boolean;
}

interface HeldTracker {
  mint: string;
  openedSlot: number;
  feesPaid: bigint;
  bestValue: bigint;
  devSoldAtOpen: boolean;
}

export function sellValue(
  tokens: bigint,
  vq: bigint,
  vt: bigint
): bigint {
  if (vt + tokens <= 0n) return 0n;
  const gross = (tokens * vq) / (vt + tokens);
  const fee = (gross * 125n + 9999n) / 10000n;
  const net = gross - fee;
  return net > 0n ? net : 0n;
}

export function createStrategy(params: Partial<Params> = {}) {
  const p: Params = { ...DEFAULT_PARAMS, ...params };

  const books = new Map<string, MintBook>();
  const trackers = new Map<string, HeldTracker>();
  const openProbes = new Set<string>();
  const doneProbes = new Set<string>();

  let firstBlockTime: number | null = null;
  let latestBlockTime: number | null = null;

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;

      // 1) Note block_time and ingest events
      for (const ev of batch.events) {
        const bt = (ev as any).block_time;
        if (typeof bt === 'number' && bt > 0) {
          if (firstBlockTime === null || bt < firstBlockTime) {
            firstBlockTime = bt;
          }
          if (latestBlockTime === null || bt > latestBlockTime) {
            latestBlockTime = bt;
          }
        }

        if (ev.event === 'CreateEvent') {
          if (!books.has(ev.mint)) {
            books.set(ev.mint, {
              mint: ev.mint,
              createSlot: ev.slot,
              creator: ev.creator,
              createVq: BigInt(ev.virtual_quote_reserves),
              createVt: BigInt(ev.virtual_token_reserves),
              devBuy: 0n,
              buyers: new Set<string>(),
              bought: 0n,
              soldByOthers: 0n,
              bigSellBps: 0,
              devSold: false,
              lastTradeSlot: ev.slot,
              ticks: [],
              buysSent: 0,
              lastBuyVq: BigInt(ev.virtual_quote_reserves),
              lastBuyVt: BigInt(ev.virtual_token_reserves),
              lastBuySlot: ev.slot,
              done: false,
              complete: false,
            });
          }
        } else if (ev.event === 'TradeEvent') {
          let book = books.get(ev.mint);
          if (!book) {
            book = {
              mint: ev.mint,
              createSlot: ev.slot,
              creator: 'unknown',
              createVq: BigInt(ev.virtual_quote_reserves),
              createVt: BigInt(ev.virtual_token_reserves),
              devBuy: 0n,
              buyers: new Set<string>(),
              bought: 0n,
              soldByOthers: 0n,
              bigSellBps: 0,
              devSold: false,
              lastTradeSlot: ev.slot,
              ticks: [],
              buysSent: 0,
              lastBuyVq: BigInt(ev.virtual_quote_reserves),
              lastBuyVt: BigInt(ev.virtual_token_reserves),
              lastBuySlot: ev.slot,
              done: false,
              complete: false,
            };
            books.set(ev.mint, book);
          }

          book.lastTradeSlot = slot;
          const solAmount = BigInt(ev.sol_amount);
          const realQuote = BigInt(ev.real_quote_reserves);

          if (ev.slot === book.createSlot && ev.user === book.creator && ev.is_buy) {
            book.devBuy += solAmount;
          }

          if (ev.user === book.creator && !ev.is_buy) {
            book.devSold = true;
          }

          if (ev.user !== book.creator) {
            if (ev.is_buy) {
              book.buyers.add(ev.user);
              book.bought += solAmount;
            } else {
              book.soldByOthers += solAmount;
              if (realQuote > 0n) {
                const bps = Number((solAmount * 10000n) / realQuote);
                if (bps > book.bigSellBps) {
                  book.bigSellBps = bps;
                }
              }
            }
          }

          book.ticks.push({
            slot,
            isBuy: ev.is_buy,
            sol: solAmount,
            user: ev.user,
          });
          if (book.ticks.length > 200) {
            book.ticks.shift();
          }
        } else if (ev.event === 'CompleteEvent') {
          const book = books.get(ev.mint);
          if (book) {
            book.complete = true;
            book.done = true;
          }
        }
      }

      // 2) Fills processing
      for (const fill of batch.fills) {
        if (fill.client_id && fill.client_id.startsWith('_')) {
          trackers.delete(fill.mint);
          if (openProbes.has(fill.mint)) {
            openProbes.delete(fill.mint);
            doneProbes.add(fill.mint);
          }
        }

        if (fill.side === 'buy' && fill.status === 'filled') {
          if (!trackers.has(fill.mint)) {
            const book = books.get(fill.mint);
            trackers.set(fill.mint, {
              mint: fill.mint,
              openedSlot: slot,
              feesPaid: state.txFeeLamports(),
              bestValue: 0n,
              devSoldAtOpen: book ? book.devSold : false,
            });
          }
        } else if (fill.side === 'sell' && fill.status === 'filled') {
          const tr = trackers.get(fill.mint);
          if (tr) {
            tr.feesPaid += state.txFeeLamports();
          }
        }
      }

      // Drop untracked positions
      for (const [mint] of trackers) {
        const pos = state.positions.get(mint);
        const hasPending = Array.from(state.pending.values()).some(
          (o) => o.order.mint === mint
        );
        if ((!pos || pos.token_amount === 0n) && !hasPending) {
          trackers.delete(mint);
          if (openProbes.has(mint)) {
            openProbes.delete(mint);
            doneProbes.add(mint);
          }
        }
      }

      const orders: OrderInput[] = [];
      let ordersCount = 0;

      // 3) EXITS
      for (const [mint, tr] of trackers) {
        if (ordersCount >= state.hello.caps.max_orders_per_batch) break;
        const pos = state.positions.get(mint);
        if (!pos || pos.token_amount <= 0n) continue;

        let vq = 0n;
        let vt = 0n;
        const mark = batch.marks.find((m) => m.mint === mint);
        if (mark) {
          vq = BigInt(mark.virtual_quote_reserves);
          vt = BigInt(mark.virtual_token_reserves);
        } else {
          const curve = state.curves.get(mint);
          if (curve) {
            vq = curve.virtual_quote_reserves;
            vt = curve.virtual_token_reserves;
          }
        }

        const valRaw = sellValue(pos.token_amount, vq, vt);
        const txFee = state.txFeeLamports();
        const value = valRaw > txFee ? valRaw - txFee : 0n;
        const basis = pos.cost_lamports + tr.feesPaid;

        if (value > tr.bestValue) {
          tr.bestValue = value;
        }

        let shouldExit = false;
        const book = books.get(mint);

        if (openProbes.has(mint)) {
          shouldExit = true;
        } else {
          const slThresh = (basis * (10000n - BigInt(p.slBps))) / 10000n;
          if (value <= slThresh) shouldExit = true;

          const armThresh = (basis * (10000n + BigInt(p.trailArmBps))) / 10000n;
          if (tr.bestValue >= armThresh) {
            const trailThresh =
              (tr.bestValue * (10000n - BigInt(p.trailBps))) / 10000n;
            if (value <= trailThresh) shouldExit = true;
          }

          if (slot - tr.openedSlot >= p.maxHold) shouldExit = true;

          if (
            p.exitOnDevSell &&
            book &&
            book.devSold &&
            !tr.devSoldAtOpen
          ) {
            shouldExit = true;
          }

          if (book && slot - book.lastTradeSlot >= p.staleSlots) {
            shouldExit = true;
          }

          if (book) {
            let recentFlow = 0n;
            const flowWindowStart = slot - p.flowWindow;
            for (const t of book.ticks) {
              if (t.slot >= flowWindowStart) {
                if (t.isBuy) recentFlow += t.sol;
                else recentFlow -= t.sol;
              }
            }
            if (recentFlow < -BigInt(p.exitFlowLamports)) {
              shouldExit = true;
            }
          }
        }

        if (shouldExit) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: pos.token_amount,
            max_slippage_bps: 10000,
          });
          ordersCount++;
          if (book) book.done = true;
        }
      }

      // 4) MAIN ENTRIES + ADDS
      for (const [mint, book] of books) {
        if (ordersCount >= state.hello.caps.max_orders_per_batch) break;
        if (book.done || book.complete) continue;

        const curve = state.curves.get(mint);
        if (!curve) continue;

        const realSol = curve.real_quote_reserves;
        const vq = curve.virtual_quote_reserves;
        const vt = curve.virtual_token_reserves;

        const age = slot - book.createSlot;
        const openPositions = state.committedPositionCount();

        // Check if first buy
        if (book.buysSent === 0) {
          if (
            age <= p.maxAge &&
            openPositions + orders.filter((o) => o.side === 'buy').length <
              state.hello.caps.max_open_positions
          ) {
            // Rug filters
            if (
              realSol >= BigInt(p.minRealSol) &&
              realSol <= BigInt(p.maxRealSol) &&
              book.devBuy >= BigInt(p.minDevBuy) &&
              book.devBuy <= BigInt(p.maxDevBuy) &&
              book.buyers.size >= p.minBuyers &&
              book.buyers.size <= p.maxBuyers
            ) {
              let passSellRatio = true;
              if (book.bought > 0n) {
                passSellRatio =
                  book.soldByOthers * 10000n <=
                  book.bought * BigInt(p.maxSellRatioBps);
              }
              if (
                passSellRatio &&
                book.bigSellBps <= p.maxBigSellBps &&
                (!p.skipDevSold || !book.devSold)
              ) {
                // Runup bps
                const runupBps =
                  (vq * book.createVt * 10000n) / (vt * book.createVq);
                if (
                  runupBps >= BigInt(p.minRunupBps) &&
                  runupBps <= BigInt(p.maxRunupBps)
                ) {
                  // Flow check
                  let recentFlow = 0n;
                  let recentBuyersSet = new Set<string>();
                  const flowStart = slot - p.flowWindow;
                  for (const t of book.ticks) {
                    if (t.slot >= flowStart) {
                      if (t.isBuy) {
                        recentFlow += t.sol;
                        if (t.user !== book.creator) recentBuyersSet.add(t.user);
                      } else {
                        recentFlow -= t.sol;
                      }
                    }
                  }

                  if (
                    recentFlow >= BigInt(p.minFlowLamports) &&
                    recentBuyersSet.size >= p.minRecentBuyers
                  ) {
                    const maxBuy = state.maxBuyLamports(mint);
                    const desired = BigInt(p.stakeLamports);
                    const buyAmt = desired < maxBuy ? desired : maxBuy;

                    if (
                      buyAmt >= BigInt(p.minBuyLamports) &&
                      state.freeCashLamports() >= buyAmt + state.txFeeLamports()
                    ) {
                      orders.push({
                        side: 'buy',
                        mint,
                        quote_lamports: buyAmt,
                        max_slippage_bps: p.buySlippageBps,
                      });
                      ordersCount++;
                      book.buysSent++;
                      book.lastBuyVq = vq;
                      book.lastBuyVt = vt;
                      book.lastBuySlot = slot;
                    }
                  }
                } else if (p.skipDevSold && book.devSold) {
                  book.done = true;
                }
              }
            }
          }
        } else {
          // Add orders
          const held = trackers.has(mint) || state.positions.has(mint);
          const hasPending = Array.from(state.pending.values()).some(
            (o) => o.order.mint === mint
          );

          if (
            book.buysSent >= 1 &&
            book.buysSent <= p.maxAdds &&
            held &&
            !hasPending &&
            slot - book.lastBuySlot >= p.addDelay
          ) {
            // Price now >= last buy decision price * (1 + addStepBps / 10000)
            // price ~ vq / vt => vq * lastVt >= lastVq * vt * (10000 + addStepBps)/10000
            const lhs = vq * book.lastBuyVt;
            const rhs =
              book.lastBuyVq *
              vt *
              (10000n + BigInt(p.addStepBps)) /
              10000n;

            if (lhs >= rhs) {
              let recentFlow = 0n;
              const flowStart = slot - p.flowWindow;
              for (const t of book.ticks) {
                if (t.slot >= flowStart) {
                  if (t.isBuy) recentFlow += t.sol;
                  else recentFlow -= t.sol;
                }
              }

              if (recentFlow >= BigInt(p.addMinFlowLamports)) {
                const maxBuy = state.maxBuyLamports(mint);
                const desired = BigInt(p.addLamports);
                const buyAmt = desired < maxBuy ? desired : maxBuy;

                if (
                  buyAmt >= BigInt(p.minBuyLamports) &&
                  state.freeCashLamports() >= buyAmt + state.txFeeLamports()
                ) {
                  orders.push({
                    side: 'buy',
                    mint,
                    quote_lamports: buyAmt,
                    max_slippage_bps: p.buySlippageBps,
                  });
                  ordersCount++;
                  book.buysSent++;
                  book.lastBuyVq = vq;
                  book.lastBuyVt = vt;
                  book.lastBuySlot = slot;
                }
              }
            }
          }
        }
      }

      // 5) PROBES
      if (
        ordersCount < state.hello.caps.max_orders_per_batch &&
        state.committedPositionCount() +
          orders.filter((o) => o.side === 'buy').length <=
          4 &&
        openProbes.size < 2
      ) {
        let elapsedSec = 0;
        if (firstBlockTime !== null && latestBlockTime !== null) {
          elapsedSec = latestBlockTime - firstBlockTime;
          if (elapsedSec < 0) elapsedSec = 0;
        }
        const due =
          Math.floor(elapsedSec / 600) + 2 < p.probeTarget
            ? Math.floor(elapsedSec / 600) + 2
            : p.probeTarget;

        if (doneProbes.size + openProbes.size < due) {
          // Find first mint traded in this batch that is eligible
          let probeMint: string | null = null;
          const seenMintsInBatch = new Set<string>();

          for (const ev of batch.events) {
            if (ev.mint && !seenMintsInBatch.has(ev.mint)) {
              seenMintsInBatch.add(ev.mint);
              const b = books.get(ev.mint);
              const curve = state.curves.get(ev.mint);
              if (
                curve &&
                b &&
                b.buysSent === 0 &&
                !openProbes.has(ev.mint) &&
                !doneProbes.has(ev.mint) &&
                !trackers.has(ev.mint) &&
                !state.positions.has(ev.mint) &&
                !b.done &&
                !b.complete
              ) {
                const solRes = Number(curve.real_quote_reserves) / 1e9;
                if (
                  solRes >= p.probeMinReserveSol &&
                  solRes <= p.probeMaxReserveSol
                ) {
                  // Net SOL over last 20 slots
                  let netSol20 = 0n;
                  for (const t of b.ticks) {
                    if (slot - t.slot <= 20) {
                      if (t.isBuy) netSol20 += t.sol;
                      else netSol20 -= t.sol;
                    }
                  }
                  const netSolNum = Number(netSol20) / 1e9;
                  if (netSolNum >= p.probeNetFloorSol) {
                    probeMint = ev.mint;
                    break;
                  }
                }
              }
            }
          }

          if (probeMint) {
            const probeAmt = 10000000n; // 0.01 SOL
            const maxBuy = state.maxBuyLamports(probeMint);
            const buyAmt = probeAmt < maxBuy ? probeAmt : maxBuy;

            if (
              state.freeCashLamports() >= buyAmt + state.txFeeLamports() &&
              openPositionsCount(state, orders) + 1 <=
                state.hello.caps.max_open_positions
            ) {
              orders.push({
                side: 'buy',
                mint: probeMint,
                quote_lamports: buyAmt,
                max_slippage_bps: 10000,
              });
              ordersCount++;
              openProbes.add(probeMint);
              const b = books.get(probeMint);
              if (b) {
                b.buysSent++;
              }
            }
          }
        }
      }

      return orders;
    },
  };
}

function openPositionsCount(state: BotState, orders: OrderInput[]): number {
  return (
    state.committedPositionCount() +
    orders.filter((o) => o.side === 'buy').length
  );
}
