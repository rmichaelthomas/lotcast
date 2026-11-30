// The draw page's flow with no DOM: seal the question, post the request, check the answer against
// what was sent, wait for the receipt, check that, and survive a reload in between. Everything that
// needs trust runs in Guion (the entry points in verify.gu); this file only moves bytes and waits.

export const STEPS = 5000000; // the same budget the checker uses
export const PENDING_KEY = 'lotcast:pending';
export const LAST_KEY = 'lotcast:last';
const WEEK = 7 * 24 * 60 * 60 * 1000;
// What a draw asks for when the service's source report can't be read: drand and the other beacons.
export const STANDARD_SOURCES = ['curby-rng', 'drand-quicknet', 'nist-beacon-2'];
const REPORT_TRIES = 6;
const REPORT_PAUSE = 2000;
const TEN_MINUTES = 10 * 60 * 1000;
const FIRST_BACKOFF = 2000;
const LAST_BACKOFF = 10000;
const SLOW_POLL = 30000;

export const MESSAGES = {
  'rate-limited': 'Lotcast is getting a lot of requests from this connection. Try again in a minute.',
  unreachable: "Couldn't reach Lotcast. Check your connection and try again.",
  'anchor-failed': "This draw couldn't be time-stamped, so nothing was drawn. You can draw again.",
  'not-found': "Lotcast can't find this draw any more, so nothing more will arrive. You can draw again.",
  'still-waiting': 'Your draw is still waiting for random numbers. Leave this page open, or come back later on this device.',
};

const failure = (kind, message) => ({ kind, message });
const untrusted = (problem) => failure('untrusted', `Do not trust this draw: ${problem}`);
const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

// deps.vm(entry, args) -> string, built from Guion's browser VM and public/verify.gub.
export function makeVm(run, modules, artifact, steps = STEPS) {
  return (entry, args) => {
    const out = run(modules, artifact, { steps, allowRaisedSteps: true }, { entry, arguments: args });
    if (!out.ok) throw new Error(`the checker failed: ${out.message || out.code}`);
    return out.value;
  };
}

// The names the page uses for the sources it waits on.
export const SOURCE_NAMES = { 'drand-quicknet': 'drand', 'nist-beacon-2': 'NIST', 'curby-rng': 'CURBy' };

// While any of these is waited on, no random source is in yet: the service asks the other sources only
// once the anchor time has passed and the drand round is in, and names only what it is stuck on.
const BEFORE_SOURCES = ['log', 'anchor', 'anchor-time', 'not-before', 'drand-quicknet'];

// The sources a draw asks for: drand and every other beacon the service reports publishing, by the
// same rule as the command line (draw_sources in Guion). A sleeping service answers with an old report
// and wakes up, so a stale one is asked for again, a few times; with no recent report the standard
// set is used. The choice is fixed in the logged request before any of its numbers exist.
export async function chooseSources(deps) {
  const { vm, fetch } = deps;
  const sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const nowSeconds = () => String(Math.floor((deps.now ? deps.now() : Date.now()) / 1000));
  let report = '';
  for (let tries = 1; tries <= REPORT_TRIES; tries += 1) {
    try {
      const res = await fetch('/v1/sources');
      if (res.ok) {
        report = await res.text();
        const chosen = JSON.parse(vm('draw_sources', [report, nowSeconds()]));
        if (isFresh(report, Number(nowSeconds()))) return chosen;
      }
    } catch {
      break; // the service can't be reached: the draw itself will say so
    }
    if (tries < REPORT_TRIES) await sleep(REPORT_PAUSE);
  }
  return JSON.parse(vm('draw_sources', [report, nowSeconds()]));
}

// Only decides whether to ask again; which sources a report gives is decided in Guion.
function isFresh(text, now) {
  try {
    const checked = JSON.parse(text)?.checked_at;
    return Number.isInteger(checked) && Math.abs(now - checked) <= 180;
  } catch {
    return false;
  }
}

// The sources a pending draw asked for, read from its request.
export function sourcesOf(pending) {
  try {
    const listed = JSON.parse(pending?.request_json ?? '{}').sources;
    return Array.isArray(listed) && listed.length ? listed : STANDARD_SOURCES;
  } catch {
    return STANDARD_SOURCES;
  }
}

// What the visitor can be told from a view: how far along the draw is, and which sources are still
// out. The service lists only what holds the draw up, so the count is worked out from that: nothing
// is in until drand is, and after that every requested source not listed is in.
export function progress(view, sources = STANDARD_SOURCES) {
  const waiting = Array.isArray(view?.waiting_on) ? view.waiting_on : [];
  const on = (source) => waiting.some((w) => w.source === source);
  const done = view?.status === 'complete';
  const beforeSources = BEFORE_SOURCES.some(on);
  const stillOut = sources.filter((s) => s !== 'drand-quicknet' && on(s));
  let sourcesIn = sources.length - stillOut.length;
  if (beforeSources) sourcesIn = 0;
  if (done) sourcesIn = sources.length;
  return {
    logged: done || !on('log'),
    stamped: done || (!on('log') && !on('anchor')),
    sourcesIn,
    sourcesTotal: sources.length,
    waitingOn: done || beforeSources ? [] : stillOut.map((s) => SOURCE_NAMES[s] ?? s),
    done,
  };
}

function readRecord(store, key) {
  try {
    const raw = store.getItem(key);
    if (!raw) return null;
    const record = JSON.parse(raw);
    return record && typeof record.id === 'string' ? record : null;
  } catch {
    return null;
  }
}

function remove(store, key) {
  try { store.removeItem(key); } catch { /* storage may be unavailable */ }
}

// A pending draw waiting on this device. One older than a week is dropped.
export function resumePending(store, now = Date.now()) {
  const pending = readRecord(store, PENDING_KEY);
  if (pending && now - pending.startedAt > WEEK) {
    remove(store, PENDING_KEY);
    return null;
  }
  return pending;
}

// The draw that finished last on this device, kept so a reload shows it again (and the question and
// salt can still be saved). One older than a week is dropped.
export function resumeLast(store, now = Date.now()) {
  const last = readRecord(store, LAST_KEY);
  if (last && now - last.finishedAt > WEEK) {
    remove(store, LAST_KEY);
    return null;
  }
  return last;
}

export const forgetLast = (store) => remove(store, LAST_KEY);

// Only this draw's own record: another tab may have a newer draw pending.
function clearPending(store, id) {
  try {
    const raw = store.getItem(PENDING_KEY);
    if (raw === null) return;
    let stored = null;
    try { stored = JSON.parse(raw); } catch { /* a damaged record is removed */ }
    if (stored === null || stored.id === id) store.removeItem(PENDING_KEY);
  } catch { /* storage may be unavailable */ }
}

// The key a draw is checked against: the one the page publishes, else one typed into the check box.
export function chooseOperatorKey(published, typed) {
  if (/^[0-9a-f]{64}$/.test(published ?? '')) return published;
  const t = (typed ?? '').trim().toLowerCase();
  return /^[0-9a-f]{64}$/.test(t) ? t : '';
}

// A queued view has no index or promise yet: there is nothing to check and nothing to show.
const queued = (view) => view && view.status === 'pending' && view.promise === undefined && (view.waiting_on ?? []).some((w) => w.source === 'log');

export async function loadRegistry(fetch) {
  const res = await fetch('/v1/registry');
  if (!res.ok) throw new Error(`the registry returned ${res.status}`);
  return JSON.parse(await res.text());
}

async function readJson(res) {
  try { return JSON.parse(await res.text()); } catch { return null; }
}

// choice = { tradition, method, options: {..text}, question }
export async function startDraw(choice, deps) {
  const { vm, fetch, random, store, operatorKey } = deps;
  const nonceHex = hex(random(32));
  const saltHex = hex(random(32));
  const question = choice.question ?? '';
  const sources = choice.sources ?? STANDARD_SOURCES;
  const plan = JSON.parse(vm('draw_plan', [choice.tradition, choice.method, JSON.stringify(choice.options ?? {}), question, nonceHex, saltHex, JSON.stringify(sources)]));
  if (plan.error) return failure('refused', `Lotcast turned this request down: ${plan.error}`);
  let res;
  try {
    res = await fetch('/v1/draws', { method: 'POST', headers: { 'content-type': 'application/json' }, body: plan.body });
  } catch {
    return failure('unreachable', MESSAGES.unreachable);
  }
  if (res.status === 429) return failure('rate-limited', MESSAGES['rate-limited']);
  const reply = await readJson(res);
  // The writer had not logged the request yet: a 202 with a queued view, or a 503 E_BUSY. Either way
  // the draw exists; the poll binds it once it has a promise.
  const busy = (res.status === 503 && reply?.error?.code === 'E_BUSY') || (res.ok && queued(reply));
  if (!res.ok && !busy) {
    return failure('refused', `Lotcast turned this request down: ${reply?.error?.message ?? `status ${res.status}`}`);
  }
  if (!busy) {
    const problem = vm('check_view', [JSON.stringify(reply), operatorKey, plan.request_json, plan.entry_hash]);
    if (problem !== '') return untrusted(problem);
  }
  const pending = {
    id: plan.entry_hash.slice(0, 32),
    index: busy ? null : reply.index,
    tradition: choice.tradition,
    method: choice.method,
    request_json: plan.request_json,
    entry_hash: plan.entry_hash,
    question: plan.asked ? question : '',
    salt_hex: saltHex,
    startedAt: deps.now ? deps.now() : Date.now(),
  };
  try { store.setItem(PENDING_KEY, JSON.stringify(pending)); } catch { /* the draw still works without storage */ }
  return pending;
}

// onStillWaiting(message) is called once, after ten minutes; polling then goes on every 30 seconds
// until the draw is done, so a tab left open eventually shows the result.
export async function pollDraw(pending, deps, onProgress = () => {}, onStillWaiting = () => {}) {
  const { vm, fetch, store, operatorKey, sleep, now } = deps;
  let backoff = FIRST_BACKOFF;
  // Asked after each poll, never before the first: a draw picked up again after a long absence
  // is looked at once, and may well be done.
  const waitedTooLong = () => now() - pending.startedAt >= TEN_MINUTES;
  let told = false;
  const tellOnce = () => {
    if (told || !waitedTooLong()) return;
    told = true;
    onStillWaiting(MESSAGES['still-waiting']);
  };
  let notFound = 0;
  const distrust = (problem) => {
    // The answer is wrong for this draw however often it is asked again: do not serve it on every reload.
    clearPending(store, pending.id);
    return untrusted(problem);
  };
  for (;;) {
    let res;
    let text;
    try {
      res = await fetch(`/v1/draws/${pending.id}`);
      text = res.ok ? await res.text() : null;
    } catch {
      res = null;
    }
    if (res && res.status === 404) {
      notFound += 1;
      if (notFound >= 3) {
        clearPending(store, pending.id);
        return failure('not-found', MESSAGES['not-found']);
      }
    } else {
      notFound = 0;
    }
    if (!res || text === null) {
      tellOnce();
      await sleep(told ? SLOW_POLL : backoff);
      backoff = Math.min(backoff * 2, LAST_BACKOFF);
      continue;
    }
    backoff = FIRST_BACKOFF;
    let view;
    try { view = JSON.parse(text); } catch { return distrust("the service's answer is not JSON"); }
    if (!queued(view)) {
      const problem = vm('check_view', [text, operatorKey, pending.request_json, pending.entry_hash]);
      if (problem !== '') return distrust(problem);
      // The index the service promised is the index of this draw, every time it is asked.
      if (pending.index != null && view.index !== pending.index) {
        return distrust("the service changed the draw's place in the log");
      }
      if (pending.index == null) {
        pending.index = view.index;
        const stored = readRecord(store, PENDING_KEY);
        if (stored && stored.id === pending.id) {
          try { store.setItem(PENDING_KEY, JSON.stringify({ ...stored, index: view.index })); } catch { /* optional */ }
        }
      }
    }
    onProgress(progress(view, sourcesOf(pending)), view);
    if (view.status === 'anchor-failed') {
      clearPending(store, pending.id);
      return failure('anchor-failed', MESSAGES['anchor-failed']);
    }
    if (view.status === 'complete') {
      // Load whatever the page needs to show the result before the pending record goes: a failure
      // here must not lose a draw that is already checked.
      if (deps.prepare) {
        try { await deps.prepare(); } catch { return failure('unreachable', MESSAGES.unreachable); }
      }
      const verdict = JSON.parse(vm('verify_draw', [JSON.stringify(view.receipt), operatorKey, pending.question, pending.salt_hex]));
      // The finished draw stays on this device so a reload shows it again; see resumeLast.
      const checksOut = verdict.verdict !== 'invalid' && verdict.verdict !== 'unreadable';
      try {
        if (checksOut) store.setItem(LAST_KEY, JSON.stringify({ id: pending.id, index: view.index, receipt: view.receipt, verdict, question: pending.question, salt_hex: pending.salt_hex, finishedAt: now() }));
      } catch { /* the draw is shown now even if it cannot be kept */ }
      clearPending(store, pending.id);
      return { receipt: view.receipt, outcome: view.receipt.outcome, verdict };
    }
    tellOnce();
    await sleep(told ? SLOW_POLL : (Number.isFinite(view.poll_after_ms) ? view.poll_after_ms : 2000));
  }
}
