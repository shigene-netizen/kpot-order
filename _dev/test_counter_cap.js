/* Test for the pay-at-counter CEILING — the table-tab rule.
 *
 * THE CEILING (counterCapVerdict). A pay-at-counter order reaches the kitchen
 * BEFORE any money is collected, so a guest who never shows up is a straight
 * loss — and the loss scales with the ticket. The config caps how large such an
 * order may be; anything above the cap must be prepaid.
 *
 * Getting this wrong is expensive in both directions:
 *   - too permissive → a large unpaid order is cooked and never collected;
 *   - too strict     → the store silently stops taking large orders at all,
 *                      which is worse than the risk the cap guards against.
 * That second danger is why this rule — alone among the money rules — fails
 * OPEN when no online method is configured. It is also why it is now a
 * TABLE-TAB rule: since 2026-10-22 the counter is dine-in only (see
 * counterChannelVerdict), so no pickup or delivery order can reach this line.
 *
 * The channel ban itself is tested in _dev/test_prepay.js, next to the kitchen
 * arm it belongs with. What stays here is the ceiling, plus one structural
 * check that the ban is still wired AHEAD of it — a big pickup order must be
 * refused for the channel, not for its size.
 *
 * The rule lives in server.js. This test LIFTS THE FUNCTION OUT of the source
 * and exercises it directly, rather than re-implementing it — a
 * re-implementation would only prove the test agrees with itself.
 *
 * Run:  node _dev/test_counter_cap.js
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.dirname(__dirname);
const src = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');

function grab(name) {
  const start = src.indexOf('function ' + name + '(');
  if (start < 0) throw new Error('could not find ' + name + '() in server.js');
  let i = src.indexOf('{', start), depth = 0;
  for (let j = i; j < src.length; j++) {
    if (src[j] === '{') depth++;
    else if (src[j] === '}' && --depth === 0) return src.slice(start, j + 1);
  }
  throw new Error('unterminated ' + name + '()');
}

const ctx = { console };
vm.createContext(ctx);
vm.runInContext(
  grab('counterCapVerdict') + '\n' +
  'this.verdict = (total, payMethod, cfg, online) => counterCapVerdict(total, payMethod, cfg, online);',
  ctx
);

const verdict = (total, payMethod, cfg, online) => ctx.verdict(total, payMethod, cfg, online);

/* Config shapes used below. */
const cap30 = { payment: { counter: { maxTotal: 30 } } };
const noCap = { payment: { counter: {} } };
const capOff = { payment: { counter: { maxTotal: 0 } } };
const capGarbage = { payment: { counter: { maxTotal: 'abc' } } };
const capNegative = { payment: { counter: { maxTotal: -5 } } };

let pass = 0, fail = 0;
function check(desc, got, wantBlocked, wantCode) {
  const ok = got.blocked === wantBlocked && (!wantBlocked || got.code === wantCode);
  if (ok) pass++; else fail++;
  console.log(
    (ok ? '  ok  ' : '  FAIL') + '  ' + desc +
    '\n         want=' + (wantBlocked ? 'BLOCKED(' + wantCode + ')' : 'allowed') +
    '  got=' + (got.blocked ? 'BLOCKED(' + got.code + ')' : 'allowed')
  );
}

/* --- under and at the cap: still allowed --------------------------------- */
check('$12 counter, cap $30, online available → allowed',
  verdict(12, 'counter', cap30, true), false);
check('$30.00 EXACTLY at the cap → allowed (cap is a ceiling, not a wall)',
  verdict(30, 'counter', cap30, true), false);
check('$29.99 just under → allowed',
  verdict(29.99, 'counter', cap30, true), false);

/* --- over the cap: refused ----------------------------------------------- */
check('$30.01 one cent over → BLOCKED',
  verdict(30.01, 'counter', cap30, true), true, 'counter_over_cap');
check('$45 over → BLOCKED',
  verdict(45, 'counter', cap30, true), true, 'counter_over_cap');
check('$150 large party order → BLOCKED',
  verdict(150, 'counter', cap30, true), true, 'counter_over_cap');

/* --- no online alternative: the cap must NOT bite ------------------------ */
/* Otherwise a shop with no card processing would silently stop taking every
   order above the cap — a self-inflicted outage. */
check('over cap but NO online method → allowed (never lock out large orders)',
  verdict(150, 'counter', cap30, false), false);

/* --- cap switched off ---------------------------------------------------- */
check('maxTotal 0 → cap off, $150 allowed',
  verdict(150, 'counter', capOff, true), false);
check('maxTotal missing → cap off, $150 allowed',
  verdict(150, 'counter', noCap, true), false);
check('maxTotal garbage ("abc") → treated as no cap',
  verdict(150, 'counter', capGarbage, true), false);
check('maxTotal negative → treated as no cap',
  verdict(150, 'counter', capNegative, true), false);
check('payment block missing entirely → no crash, allowed',
  verdict(150, 'counter', {}, true), false);
check('cfg null → no crash, allowed',
  verdict(150, 'counter', null, true), false);

/* --- the cap is about the COUNTER only ----------------------------------- */
/* A prepaid order is paid before the kitchen sees it, so its size is
   irrelevant to this rule. */
check('stripe $150 → allowed (already prepaid)',
  verdict(150, 'stripe', cap30, true), false);
check('venmo $150 → allowed',
  verdict(150, 'venmo', cap30, true), false);
check('zelle $150 → allowed',
  verdict(150, 'zelle', cap30, true), false);
check('unknown method $150 → not this rule\'s business (allowed)',
  verdict(150, 'teleport', cap30, true), false);
check('empty method $150 → allowed by this rule',
  verdict(150, '', cap30, true), false);

/* --- defensive ----------------------------------------------------------- */
check('NaN total → not blocked (never refuse on a number we cannot read)',
  verdict(NaN, 'counter', cap30, true), false);

/* ========================================================================== */
console.log('\n--- the channel ban still runs AHEAD of the ceiling ---');
/* ========================================================================== */
/* A $50 pickup order must be refused for the CHANNEL ("the counter is not on
   the menu here"), not for its size — and the ceiling must never be the thing
   a pickup guest hears about. The behaviour is proven in probe_prepay_http.js;
   this pins the wiring, which is the half a refactor silently reverses. */
const channelAt = src.indexOf('counterChannelVerdict(body.payMethod');
const capAt = src.indexOf('counterCapVerdict(priced.total');
const orderOk = channelAt > 0 && capAt > 0 && channelAt < capAt;
if (orderOk) pass++; else fail++;
console.log((orderOk ? '  ok  ' : '  FAIL') +
  '  handleCreateOrder calls counterChannelVerdict BEFORE counterCapVerdict' +
  (orderOk ? '' : '\n         channelAt=' + channelAt + ' capAt=' + capAt));

/* --- the shipped config really does set $20 ------------------------------ */
/* Pins the owner's actual decision (2026-12-10: lowered from $30 to $20), so a
   stray edit to config.js is caught. Comments are stripped first: the config's
   own explanatory comment mentions "maxTotal: 0", and a naive regex reads that
   as the real setting. */
const configSrc = fs.readFileSync(path.join(ROOT, 'assets', 'config.js'), 'utf8');
const configCode = configSrc
  .replace(/\/\*[\s\S]*?\*\//g, '')   // block comments
  .replace(/\/\/[^\n]*/g, '');        // line comments
const m = configCode.match(/counter:\s*\{[\s\S]*?maxTotal:\s*([0-9.]+)/);
const shipped = m ? Number(m[1]) : null;
const cfgOk = shipped === 20;
if (cfgOk) pass++; else fail++;
console.log((cfgOk ? '  ok  ' : '  FAIL') +
  '  config.js ships maxTotal = 20 (owner decision, 2026-12-10)' +
  (cfgOk ? '' : '\n         parsed maxTotal = ' + shipped));

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
