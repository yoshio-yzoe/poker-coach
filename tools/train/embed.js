'use strict';
// Writes solver output and tuned parameters into index.html between the /*<PF_DATA>*/ and /*<STRONG_PARAMS>*/
// markers. Strategies are quantized to 1/63 and packed as base64 digits with run-length compression;
// the decoder is pfNode() in index.html.
//
// usage: node embed.js [--clear-pf] [--pf dir-with-pf_n*.json] [--params params.json] [--index path] [--note text]
const fs = require('fs');
const path = require('path');
const { INDEX } = require('./engine');

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const NC = 169;
const Q = 63;

// Quantizes probabilities to integers summing to Q (largest remainder), returning the first A-1 of them.
function quantize(p) {
  const raw = p.map((x) => Math.max(0, x) * Q), fl = raw.map(Math.floor);
  let left = Q - fl.reduce((a, b) => a + b, 0);
  const order = raw.map((x, i) => [x - fl[i], i]).sort((a, b) => b[0] - a[0]);
  for (let k = 0; k < order.length && left > 0; k++, left--) fl[order[k][1]]++;
  return fl.slice(0, -1);
}

function encodeNode(node) { return encodeSpot(node, node.acts.length); }
// Shallow tables store the action letters instead of their number.
const encodeShallowNode = (node) => encodeSpot(node, node.acts);
function encodeSpot(node, acts) {
  const A = node.acts.length, groups = [];
  for (let c = 0; c < NC; c++) groups.push(quantize(node.p.slice(c * A, c * A + A)).map((v) => B64[v]).join(''));
  let out = '';
  for (let c = 0; c < NC;) {
    let n = 1;
    while (c + n < NC && groups[c + n] === groups[c] && n < Q) n++;
    if (n >= 2 && (A - 1) * n > A + 1) out += '*' + B64[n] + groups[c];
    else { out += groups[c]; n = 1; }
    c += n;
  }
  return `${node.key}|${acts}|${out}`;
}

function encodeFile(file) {
  const j = JSON.parse(fs.readFileSync(file, 'utf8'));
  return { n: j.n, meta: j.meta, data: j.nodes.filter((x) => x.acts.length > 1).map(encodeNode).join(';') };
}

function replaceBetween(src, tag, body) {
  const re = new RegExp(`/\\*<${tag}>\\*/[\\s\\S]*?/\\*</${tag}>\\*/`);
  if (!re.test(src)) throw new Error(`marker ${tag} not found`);
  return src.replace(re, `/*<${tag}>*/${body}/*</${tag}>*/`);
}

function main() {
  const args = process.argv.slice(2);
  const opt = (name, def) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : def; };
  const index = opt('--index', INDEX);
  let html = fs.readFileSync(index, 'utf8');
  if (args.includes('--clear-pf')) { html = replaceBetween(html, 'PF_DATA', '{}'); console.log('PF_DATA cleared'); }
  const pfDir = opt('--pf');
  if (pfDir) {
    const parts = [], metas = [];
    for (let n = 2; n <= 8; n++) {
      const f = path.join(pfDir, `pf_n${n}.json`);
      if (!fs.existsSync(f)) continue;
      const e = encodeFile(f);
      parts.push(`${n}:'${e.data}'`);
      metas.push(`n=${n}: ${e.meta.iters} iters, ${Math.round(e.meta.seconds)}s` + (e.meta.exploitabilityMbb != null ? `, exploitability ${(+e.meta.exploitabilityMbb).toFixed(2)} mbb/hand` : ''));
    }
    const note = opt('--note', '');
    const body = `{\n// ${new Date().toISOString()} ${note}\n// ${metas.join('; ')}\n${parts.join(',\n')}}`;
    html = replaceBetween(html, 'PF_DATA', body);
    console.log(`PF_DATA: ${parts.length} table sizes, ${(body.length / 1024).toFixed(1)} KB`);
  }
  const pp = opt('--params');
  if (pp) {
    const P = JSON.parse(fs.readFileSync(pp, 'utf8'));
    const r = (x) => +(+x).toFixed(4);
    const keys = Object.keys(P);
    const body = '{' + keys.map((k) => `${k}:${r(P[k])}`).join(',') + '}';
    html = replaceBetween(html, 'STRONG_PARAMS', body);
    console.log(`STRONG_PARAMS: ${keys.length} values`);
  }
  fs.writeFileSync(index, html);
}

if (require.main === module) main();
module.exports = { quantize, encodeNode, encodeShallowNode, replaceBetween, B64 };
