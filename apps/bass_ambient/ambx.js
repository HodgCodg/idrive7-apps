'use strict';
/**
 * ambx.js - the car's own ambient light interfaces (SOME/IP, not diagnosis), for finding a faster way to change the
 * lights than the body module's diagnostic writes (~270 ms each). From the owner's server (remote.js):
 *   GET  /ba/amb/catalog?q=ambient      the head unit's catalog (/etc/oap/someip/someip-interfaces.json, read only):
 *                                       every interface, field and method matching q, with its data types in full
 *   POST /ba/amb/burst                  body { iface, inst, op: 'set'|'call', name, values: [..], gapMs, watch: [fields],
 *                                       watchMs }: each value set (or the method called with it) in turn, gapMs apart;
 *                                       how long each took, and every notification of the watched fields meanwhile
 * Only interfaces about the interior / ambient light, and only their ambient / light / colour / brightness / preview
 * fields and methods, can be set or called. Node 8 syntax.
 */
const fs = require('fs');

const CATALOG = '/etc/oap/someip/someip-interfaces.json';
const IFACE_OK = /ComfortFunctionIuK|interiorillumination|InteriorLight|AmbientLight/i;
const NAME_OK = /ambient|light|colou?r|bright|hue|preview|profile/i;
const hr = () => { const t = process.hrtime(); return t[0] * 1e3 + t[1] / 1e6; };
const r1 = (x) => Math.round(x * 10) / 10;

let db = null;
function catalog() {
    if (!db) db = JSON.parse(fs.readFileSync(CATALOG, 'utf8'));
    return db;
}

function typeOf(c, ref, depth, seen) {
    const d = (c.datatypes || {})[ref];
    if (!d || depth > 4) return ref;
    if (seen.indexOf(ref) >= 0) return ref + ' (above)';
    seen = seen.concat(ref);
    if (d.type === 'struct') {
        let mem = [], dd = d;
        for (;;) { mem = (dd.members || []).concat(mem); if (!dd.extends || !c.datatypes[dd.extends]) break; dd = c.datatypes[dd.extends]; }
        const o = {}; mem.forEach((m) => { o[m.name] = typeOf(c, m.dataRef, depth + 1, seen); });
        return { struct: ref, members: o };
    }
    if (d.type === 'enum') return { enum: ref, items: d.items };
    if (d.type === 'typedef') return typeOf(c, d.dataRef || d.baseType, depth, seen);
    if (d.type === 'array') return { array: typeOf(c, d.elementDataRef, depth + 1, seen) };
    return Object.assign({ type: d.type }, d);
}

/** interfaces, fields and methods matching q (a regular expression, case ignored), types expanded */
function find(q) {
    const c = catalog(), re = new RegExp(q || 'ambient', 'i'), out = [];
    Object.keys(c.interfaces || {}).forEach((name) => {
        const it = c.interfaces[name];
        const fields = it.fields || {}, methods = it.methods || {}, events = it.events || it.broadcasts || {};
        const hitName = re.test(name);
        const pick = (o) => Object.keys(o).filter((k) => hitName || re.test(k));
        const f = pick(fields), m = pick(methods), e = pick(events);
        if (!hitName && !f.length && !m.length && !e.length) return;
        const r = { iface: name, serviceId: it.serviceId, fields: {}, methods: {}, events: {} };
        f.forEach((k) => { r.fields[k] = Object.assign({}, fields[k], { dataType: fields[k].dataRef ? typeOf(c, fields[k].dataRef, 0, []) : undefined }); });
        m.forEach((k) => {
            const x = methods[k] || {};
            const ins = (x.inParameters || x.in || x.parameters || []).map ? (x.inParameters || x.in || x.parameters || []) : [];
            r.methods[k] = Object.assign({}, x, { inTypes: ins.map((p) => ({ name: p.name, type: p.dataRef ? typeOf(c, p.dataRef, 0, []) : p })) });
        });
        e.forEach((k) => { r.events[k] = events[k]; });
        out.push(r);
    });
    return { count: out.length, interfaces: out.slice(0, 60) };
}

async function burst(signals, b, log) {
    const iface = String(b.iface || ''), inst = String(b.inst || '1'), name = String(b.name || ''), op = b.op === 'call' ? 'call' : 'set';
    if (!IFACE_OK.test(iface) || !NAME_OK.test(name)) return { error: 'only the ambient / interior light interfaces and their light fields' };
    const values = Array.isArray(b.values) ? b.values.slice(0, 200) : [];
    const gap = Math.max(0, Math.min(2000, Number(b.gapMs) || 0));
    const t0 = hr(), notes = [];
    const handlers = {};
    (Array.isArray(b.watch) ? b.watch : []).slice(0, 6).forEach((f) => { handlers[f] = (v) => notes.push({ t: r1(hr() - t0), field: f, value: v }); });
    let w = null;
    try { w = await signals.watch(iface, inst, handlers, log); } catch (e) { return { error: 'watch: ' + e }; }
    const p = w && w.proxy;
    if (!p) return { error: 'no proxy: ' + (w && w.error) };
    const sent = [];
    const start = hr();
    for (let i = 0; i < values.length; i++) {
        const a = hr();
        let res, err = null;
        try { res = op === 'set' ? await signals.set(p, name, values[i], 3000) : await signals.call(p, name, values[i], 3000); } catch (e) { err = String(e && e.message || e); }
        sent.push({ at: r1(a - t0), ms: r1(hr() - a), err, res: res === undefined ? undefined : JSON.stringify(res).slice(0, 300) });
        if (gap) await new Promise((r) => setTimeout(r, Math.max(0, start + gap * (i + 1) - hr())));
    }
    await new Promise((r) => setTimeout(r, Math.max(0, Math.min(10000, Number(b.watchMs) || 1500))));
    if (log) log.info('ambx: ' + op + ' ' + iface + '.' + name + ' x' + values.length + ', ' + notes.length + ' notifications');
    return { iface, name, op, sent, notes: notes.slice(0, 400) };
}

module.exports = { find, burst, IFACE_OK, NAME_OK };
