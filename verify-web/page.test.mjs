// Checks of the page's markup and CSS as text: node --test page.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const html = await readFile('public/index.html', 'utf8');
const allhere = JSON.parse(await readFile('allhere.json', 'utf8'));
const spec = await readFile('../docs/superpowers/specs/2026-11-25-draw-page-design.md', 'utf8');
const css = html.match(/<style>([\s\S]*?)<\/style>/)?.[1] ?? '';

const used = [...html.matchAll(/<(\w+)\b[^>]*\bdata-ahi="([^"]+)"/g)].map((m) => ({ tag: m[1].toLowerCase(), id: m[2] }));

test('every data-ahi value is in allhere.json, on the element its contract names', () => {
  assert.ok(used.length > 0);
  for (const { tag, id } of used) {
    const entry = allhere.instruments[id];
    assert.ok(entry, `${id} is not in allhere.json`);
    assert.equal(tag, entry.element, `${id} must be a <${entry.element}>, not <${tag}>`);
  }
});

test("the page uses every id in the spec's AllHereHTML table", () => {
  const table = spec.slice(spec.indexOf('AllHereHTML pieces used'), spec.indexOf('Tarot card names'));
  const wanted = new Set([...table.matchAll(/`(ahi\.[a-z-]+\.[a-z-]+)`/g)].map((m) => m[1]));
  assert.ok(wanted.size >= 14, `${wanted.size} ids in the spec table`);
  for (const id of wanted) assert.ok(used.some((u) => u.id === id), `${id} is not on the page`);
});

test('allhere.json names the AllHere commit it was copied from', () => {
  assert.match(allhere.commit, /^[0-9a-f]{40}$/);
});

test('nothing points to another origin; fonts are local', () => {
  // Plain links to other sites are fine (they load nothing). Everything the page loads must be local:
  // no src or action pointing out, and no <link> pointing out except the canonical URL.
  assert.doesNotMatch(html, /\b(?:src|action)="(?:https?:)?\/\//i);
  assert.doesNotMatch(html.replace(/<link rel="canonical"[^>]*>/, ''), /<link\b[^>]*\bhref="(?:https?:)?\/\//i);
  assert.doesNotMatch(css, /url\(\s*['"]?(?:https?:)?\/\//i);
  assert.doesNotMatch(html, /@import|fonts\.googleapis|<link[^>]+rel="preconnect"/i);
  assert.match(css, /url\(['"]?\/?fonts\/Geist-Variable\.woff2/);
  assert.match(css, /url\(['"]?\/?fonts\/GeistMono-Variable\.woff2/);
});

test('every state is in the page, and the stages are named', () => {
  for (const id of ['draw', 'waiting', 'result', 'result-iching', 'result-tarot', 'fair', 'check']) {
    assert.match(html, new RegExp(`id="${id}"`), id);
  }
});

test('all motion stops under prefers-reduced-motion', () => {
  const block = css.match(/@media \(prefers-reduced-motion: reduce\)\s*\{([\s\S]*?\})\s*\}/)?.[1] ?? '';
  assert.match(block, /animation:\s*none/);
});

function rules(source) {
  return [...source.matchAll(/([^{}@][^{}]*)\{([^{}]*)\}/g)].map((m) => ({ selector: m[1].trim(), body: m[2] }));
}

test('the seal never covers anything: it is in normal flow, after the result, in its own row', () => {
  const sealRules = rules(css).filter((r) => /\.seal\b/.test(r.selector));
  assert.ok(sealRules.length > 0);
  for (const r of sealRules) assert.doesNotMatch(r.body, /position:\s*(absolute|fixed)/, r.selector);
  const resultAt = html.indexOf('id="result"');
  const sealAt = html.indexOf('class="seal"');
  assert.ok(sealAt > resultAt, 'the seal is inside the result section');
  // The seal must sit after, not within, the hexagram figure and the card list.
  const figure = html.slice(html.indexOf('id="result-iching"'), html.indexOf('id="result-tarot"'));
  const cardList = html.slice(html.indexOf('id="result-tarot"'), sealAt);
  assert.doesNotMatch(figure, /class="seal"/);
  assert.ok(!/class="seal"/.test(cardList), 'the seal is not inside the tarot block');
  assert.ok(sealAt > html.indexOf('id="result-tarot"'));
});

test('seal red is only for the seal and the Draw button', () => {
  const holders = rules(css).filter((r) => /#c8361f|var\(--seal\)/i.test(r.body) && !/^:root$/.test(r.selector));
  assert.ok(holders.length >= 2);
  for (const r of holders) assert.match(r.selector, /\.seal|\.draw-btn/, `seal red used by ${r.selector}`);
  assert.doesNotMatch(html.replace(/<style>[\s\S]*?<\/style>/, ''), /#c8361f/i, 'no inline seal red');
});

test('the question field says it never leaves the device', () => {
  assert.match(html, /never leaves this device/);
});

test('the page says no more than names', () => {
  assert.doesNotMatch(html.replaceAll('It never tells you what it means', ''), /means|meaning|interpretation/i);
});

test('the page keeps the wording of the checker headlines', async () => {
  const script = await readFile('public/page.mjs', 'utf8');
  assert.match(script, /'verified-pending-live': \['pending', 'Not fully checked yet/);
  assert.match(script, /'verified-unanchored': \['pending', 'Partly verified/);
});

test('the question help says how long it is kept and how to forget it', () => {
  const helps = [...html.matchAll(/<span class="help">([^<]*never leaves this device[^<]*)<\/span>/g)].map((m) => m[1]);
  assert.equal(helps.length, 2, 'one under each question field');
  for (const h of helps) assert.equal(h, "It never leaves this device. Only a sealed fingerprint is sent. It's kept in this browser until you draw again or choose Forget.");
});

test('the result area has a Forget this draw on this device control, next to Draw again', () => {
  assert.match(html, /<button type="button" class="btn quiet" id="forget">Forget this draw on this device<\/button>/);
  assert.ok(html.indexOf('id="forget"') > html.indexOf('id="draw-again"'));
});

test('the page has its own favicon, so browsers do not ask the server for /favicon.ico', async () => {
  const link = html.match(/<link rel="icon" href="([^"]+)"/);
  assert.ok(link, 'no <link rel="icon">');
  assert.doesNotMatch(link[1], /^(https?:)?\/\//);
  await readFile(new URL(link[1], 'file://' + process.cwd() + '/public/'));
});

test('the page has PNG icons for browsers and phones that do not use the SVG one', async () => {
  for (const [rel, file] of [['icon', 'favicon-48.png'], ['apple-touch-icon', 'apple-touch-icon.png']]) {
    assert.match(html, new RegExp(`<link rel="${rel}" href="${file.replace('.', '\\.')}"`));
    const png = await readFile(new URL(file, 'file://' + process.cwd() + '/public/'));
    assert.equal(png.subarray(1, 4).toString(), 'PNG');
  }
});
