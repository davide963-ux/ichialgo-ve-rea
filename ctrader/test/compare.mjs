/**
 * Does the cTrader bot give the website's signals? Every price, to the last bit.
 *
 *   npm run bundle:strategy && node ctrader/test/compare.mjs [more bar files…]
 *
 * Needs the .NET 8 SDK. A bar file is t,o,h,l,c with a header, named EURUSD_….
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyseIchimoku, openExit, pipSize, stepExit } from '../../server/strategy.bundle.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const market = path.join(here, '../../fixtures/market');
const temp = mkdtempSync(path.join(tmpdir(), 'ichialgo-'));

const hex = (v) => {
  const b = Buffer.alloc(8);
  b.writeDoubleBE(v);
  return b.toString('hex');
};

/** The website's own detector and exit rule, printed the way Program.cs prints the bot's. */
function website(bars, symbol) {
  const events = [];
  for (const s of analyseIchimoku(bars, symbol, '1H').signals) {
    const at = bars.findIndex((b) => b.time === s.barTime);
    const prices = [s.entry, s.stop, ...s.targets, s.breakEven, s.breakEvenStop].map(hex).join(' ');
    events.push([at, 1, `signal ${s.barTime} ${s.direction} ${s.entryType} ${prices}`]);
    const rules = { ...s, fractions: [1 / 3, 1 / 3, 1 / 3], breakEven: { trigger: s.breakEven, stop: s.breakEvenStop } };
    let state = openExit(rules);
    for (let i = at + 1, hit = 0; i < bars.length; i++) {
      const step = stepExit(bars[i], rules, state);
      state = step.state;
      hit += step.fills.filter((f) => f.at.startsWith('tp')).length;
      if (step.done) {
        events.push([i, 0, `end ${s.barTime} ${bars[i].time} ${hit > 0 ? `tp${hit}` : step.fills[0].at}`]);
        break;
      }
    }
  }
  return events.sort((a, b) => a[0] - b[0] || a[1] - b[1]).map((e) => e[2]);
}

/** Random prices reach corners that recorded ones may not. Seeded, so a failure repeats. */
function randomMarket(seed, start, step, digits) {
  let x = seed;
  const rnd = () => ((x = (x * 48271) % 2147483647) / 2147483647) - 0.5;
  let price = start;
  const rows = ['t,o,h,l,c'];
  for (let i = 0; i < 20_000; i++) {
    const wild = 1 + 2 * Math.abs(Math.sin(i / 400));
    const open = price + (i % 120 === 0 ? rnd() * step * 8 : 0);
    const close = open + rnd() * step * 4 * wild + Math.sin(i / 90) * step * 0.3;
    const high = Math.max(open, close) + Math.abs(rnd()) * step * 2 * wild;
    const low = Math.min(open, close) - Math.abs(rnd()) * step * 2 * wild;
    rows.push([1600000000 + i * 3600, ...[open, high, low, close].map((v) => v.toFixed(digits))].join(','));
    price = close + (start - close) * 0.002;
  }
  return rows.join('\n');
}

const files = [...readdirSync(market).filter((f) => f.endsWith('.csv')).map((f) => path.join(market, f)), ...process.argv.slice(2)];
for (const seed of [11, 22, 33, 44]) {
  files.push(path.join(temp, `EURUSD_random${seed}.csv`), path.join(temp, `GBPJPY_random${seed}.csv`));
  writeFileSync(files.at(-2), randomMarket(seed, 1.1, 0.0005, 5));
  writeFileSync(files.at(-1), randomMarket(seed + 1, 190, 0.08, 3));
}

execFileSync('dotnet', ['build', path.join(here, 'test.csproj'), '-v', 'q', '-o', path.join(temp, 'out')], { stdio: 'inherit' });
let failed = 0;
for (const file of files) {
  const name = path.basename(file);
  const symbol = `${name.slice(0, 3)}/${name.slice(3, 6)}`;
  const rows = readFileSync(file, 'utf8').trim().split('\n').slice(1).map((l) => l.split(',').map(Number));
  const bars = rows.map(([time, open, high, low, close]) => ({ time, open, high, low, close, complete: true }));
  const want = website(bars, symbol);
  const got = execFileSync('dotnet', [path.join(temp, 'out/test.dll'), 'core', file, String(pipSize(symbol))], { encoding: 'utf8', maxBuffer: 1e8 })
    .trim().split('\n').filter(Boolean);
  const at = want.findIndex((l, i) => l !== got[i]);
  const same = at === -1 && want.length === got.length;
  if (!same) failed++;
  console.log(`${same ? 'same     ' : 'DIFFERENT'} ${name}: ${bars.length} bars, ${want.filter((l) => l.startsWith('signal')).length} signals`);
  if (!same) console.log(`  website ${want[at]}\n  bot     ${got[at]}`);
}
rmSync(temp, { recursive: true });
process.exit(failed ? 1 : 0);
