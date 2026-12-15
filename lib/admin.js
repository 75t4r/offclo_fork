// Admin page (/admin/). Accepts connections from this PC (loopback) only.
//   GET  /admin/             control page
//   GET  /admin/api/status   status such as the number of owned characters
//   POST /admin/api/grant_all  add every obtainable character that is not owned yet
//   POST /admin/api/favorability  raise the affection of all characters to at least the given level (body: {"level": 20}; 0 to undo)
//   POST /admin/api/reset      reset saved state such as gacha and read flags to the beginning
//   GET  /admin/api/classup_info?character_id=   cost of the next class-up and the amount on hand
//   POST /admin/api/classup_materials  top up missing materials to the required amount (body: {"character_id": "Ch..."})
//   POST /admin/api/classup_reset      undo class-ups made on this server
//   POST /admin/api/item               set an item to the given amount (body: {"id": "Item_...", "amount": 100})
//   POST /admin/api/fragments         set fragments to the given amount (body: {"amount": 300, "character_id": "Ch..." (omit for all characters)})
//   POST /admin/api/break_reset       undo limit breaks made on this server (body: {"character_id": "Ch..."}; omit for all)
//   POST /admin/api/engage_materials  set the engage materials (6 kinds) to the given amount (body: {"amount": 9999})
//   POST /admin/api/engage_reset      cancel engagements made on this server (body: {"character_id": "Ch..."}; omit for all)
const fs = require('fs');
const { L, isEn } = require('./lang');
const path = require('path');
const state = require('./state');
const masterData = require('./master');
const gacha = require('./gacha');
const engage = require('./engage');
const breakLimit = require('./breaklimit');
const classUp = require('./classup');

const { spawn } = require('child_process');
const { CACHE_ROOT } = require('./asset_root');
const PYTHON = process.env.PYTHON || 'python';
const iconFile = (id) => path.join(CACHE_ROOT, 'icon', 'default_' + String(id).slice(2) + '.png');
let iconJob = null;
// Return a page (HTML) with the display language (language in data/config.json) filled in. Replaces __UI_LANG__ in the HTML with ja / en
function sendPage(res, file) {
    const html = fs.readFileSync(path.join(__dirname, file), 'utf8').split('__UI_LANG__').join(isEn() ? 'en' : 'ja');
    res.set('Cache-Control', 'no-store').type('html').send(html);
}

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

function guard(req, res, next) {
    if (!LOOPBACK.has(req.socket.remoteAddress)) {
        return res.status(403).send('Forbidden: admin is only available from this PC.');
    }
    // Block operations from pages on other sites (reject anything not opened from the same host)
    if (req.method !== 'GET' && req.headers.origin) {
        let host = '';
        try { host = new URL(req.headers.origin).host; } catch (e) { /* reject invalid Origin */ }
        if (host !== req.headers.host) return res.status(403).json({ error: 'Cross-origin request rejected' });
    }
    next();
}

function status() {
    const s = state.load();
    const owned = gacha.ownedIds();
    const grantable = Object.keys(masterData.tables().chars).filter((id) => masterData.characterInfo(id));
    const base = gacha.baseCounts();
    return {
        owned: { main: base.main + s.mainCharacters.length, support: base.support + s.supportCharacters.length },
        base,
        added: { main: s.mainCharacters.length, support: s.supportCharacters.length },
        grantableTotal: grantable.length,
        notOwned: grantable.filter((id) => !owned.has(id)).length,
        storyReadAdded: s.storyRead.length,
        gachaGroupsPlayed: Object.keys(s.gachaHistory).length,
        selectPickGroups: Object.keys(s.selectPick).length,
        minFavorability: s.minFavorability,
        favoriteMaxLevel: masterData.favoriteMaxLevel(),
        engageMaterials: engage.materialsStatus(),
        engagedAdded: engage.engagedAdded(),
        breakLimitAdded: breakLimit.addedCount(),
        classUpAdded: classUp.addedCount(),
        stateFile: 'data/state/user_state.json'
    };
}

function grantAll() {
    const s = state.load();
    const owned = gacha.ownedIds();
    let main = 0;
    let support = 0;
    for (const id of Object.keys(masterData.tables().chars)) {
        if (!masterData.characterInfo(id) || owned.has(id)) continue;
        const made = gacha.makeCharacter(id);
        made.character.is_new = false; // Bulk grants do not get the "NEW" badge
        if (made.isMain) { s.mainCharacters.push(made.character); main++; } else { s.supportCharacters.push(made.character); support++; }
        if (made.skills[0] && made.skills[0].master_skill_id) s.skillRows.push(made.skills[0]);
        owned.add(id);
    }
    state.save();
    return { granted: { main, support, total: main + support } };
}

// Pick a title screen preset (data/title_presets.json) and write it to title in data/config.json
const config = require('./config');
const GROUP_NAMES = () => ({ default: L('既定', 'Default'), title: L('タイトル専用', 'Title screens'), memory: L('思い出背景(未確認)', 'Memory backgrounds (unconfirmed)'), bgm: L('イベントの BGM のみ(未確認)', 'Event BGM only (unconfirmed)') });
// English preset names (data/title_presets_en.json)
function presetNamesEn() {
    try { return JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'title_presets_en.json'), 'utf8')).names || {}; } catch (e) { return {}; }
}
function titleInfo() {
    const groups = GROUP_NAMES();
    const en = isEn() ? presetNamesEn() : {};
    const list = config.titlePresets().map((p) => ({ id: p.id, name: en[p.id] || p.name, group: groups[p.id.split('_')[0]] || L('その他', 'Other'), verified: !!p.verified, background: p.background, bgm: p.bgm }));
    return { current: config.get('title') || {}, resolved: config.title(), presets: list };
}
// Rewrite one entry of data/config.json (other entries are kept)
function writeConfig(key, value) {
    let raw = {};
    if (fs.existsSync(config.FILE)) {
        try { raw = JSON.parse(fs.readFileSync(config.FILE, 'utf8').replace(/^﻿/, '')); } catch (e) { return { error: L('data/config.json が JSON として読めません(カンマの抜けなど)。直してから、もう一度保存してください: ', 'data/config.json is not valid JSON (a missing comma, for example). Fix it and save again: ') + e.message }; }
    }
    raw[key] = value;
    fs.writeFileSync(config.FILE, JSON.stringify(raw, null, 2) + '\n');
    return { ok: true };
}

// Master data language. en can be selected only when it has been built with tools/build_lang_master.py
const LANGS = () => [{ id: 'ja', name: L('日本語', 'Japanese (日本語)') }, { id: 'en', name: L('English(英語)', 'English') }];
function langInfo(app) {
    const guid = app.locals.currentMasterGuid ? app.locals.currentMasterGuid() : null;
    const src = app.locals.sourceMasterGuid ? app.locals.sourceMasterGuid() : null;
    let map = {};
    try { map = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'lang_masters.json'), 'utf8')); } catch (e) { /* missing */ }
    const have = map[src] || {};
    return { current: String(config.get('language') || 'ja'), masterGuid: guid, languages: LANGS().map((l) => ({ ...l, available: l.id === 'ja' || !!have[l.id] })) };
}

module.exports = function register(app) {
    app.use('/admin', guard);
    app.get('/admin/api/title', (req, res) => res.json(titleInfo()));
    app.post('/admin/api/title', (req, res) => {
        const id = String((req.body && req.body.preset) || '');
        if (!config.titlePresets().some((p) => p.id === id)) return res.status(400).json({ error: L('プリセットがありません: ', 'No such preset: ') + id });
        const r = writeConfig('title', { preset: id }); // When a preset is chosen, remove the individual values (if left, they take precedence)
        if (r.error) return res.status(400).json(r);
        console.log(L('admin: タイトル画面のプリセット =', 'admin: title preset ='), id);
        res.json(titleInfo());
    });
    app.get('/admin/api/language', (req, res) => res.json(langInfo(req.app)));
    app.post('/admin/api/language', (req, res) => {
        const id = String((req.body && req.body.language) || '');
        const l = langInfo(req.app).languages.find((x) => x.id === id);
        if (!l) return res.status(400).json({ error: L('言語がありません: ', 'No such language: ') + id });
        const r = writeConfig('language', id);
        if (r.error) return res.status(400).json(r);
        console.log(L('admin: 言語 =', 'admin: language ='), id);
        res.json(langInfo(req.app));
    });
    app.get('/admin', (req, res) => sendPage(res, 'admin.html')); // A trailing slash matches the same route
    app.get('/admin/api/status', (req, res) => res.json(status()));
    app.post('/admin/api/grant_all', (req, res) => {
        const result = grantAll();
        console.log(L('admin: 付与', 'admin: granted'), result.granted);
        res.json({ ...result, status: status() });
    });
    app.post('/admin/api/favorability', (req, res) => {
        const level = Number(req.body && req.body.level);
        const max = masterData.favoriteMaxLevel();
        if (!Number.isInteger(level) || level < 0 || level > max) {
            return res.status(400).json({ error: 'level must be an integer between 0 and ' + max });
        }
        state.load().minFavorability = level <= 1 ? 0 : level;
        state.save();
        console.log(L('admin: 好感度の下限 =', 'admin: min favorability ='), level);
        res.json({ minFavorability: state.load().minFavorability, status: status() });
    });
    // Class-up: cost of the next stage and amount on hand / top up shortages / undo what was raised on this server / set an item to the given amount
    const nameOf = (id) => { const r = masterData.tables().chars[id]; return r ? r[2] : id; };
    app.get('/admin/api/classup_info', (req, res) => {
        const id = String(req.query.character_id || '');
        res.json({ character_id: id, name: nameOf(id), ...classUp.nextInfo(id) });
    });
    app.post('/admin/api/classup_materials', (req, res) => {
        const id = String((req.body && req.body.character_id) || '');
        const r = classUp.topUp(id);
        if (r.error) return res.status(400).json({ error: r.error });
        console.log(L('admin: クラスアップの素材', 'admin: classup materials'), id, JSON.stringify(r.added));
        res.json({ character_id: id, name: nameOf(id), ...r, status: status() });
    });
    app.post('/admin/api/classup_reset', (req, res) => {
        classUp.reset((req.body && req.body.character_id) || null);
        console.log(L('admin: クラスアップを戻す', 'admin: class up reset'), (req.body && req.body.character_id) || L('(全員)', '(all)'));
        res.json({ status: status() });
    });
    app.post('/admin/api/item', (req, res) => {
        const id = String((req.body && req.body.id) || '');
        const amount = Number(req.body && req.body.amount);
        if (!/^[A-Za-z0-9_]+$/.test(id) || !Number.isInteger(amount) || amount < 0 || amount > 2000000000) return res.status(400).json({ error: 'id and amount (0..2000000000) are required' });
        engage.setItemAmount(id, amount);
        console.log(L('admin: アイテム', 'admin: item'), id, '=', amount);
        res.json({ id, amount, status: status() });
    });
    // Set fragments (limit-break material) to the given amount. With character_id only that character's; otherwise all characters'
    app.post('/admin/api/fragments', (req, res) => {
        const amount = Number(req.body && req.body.amount);
        if (!Number.isInteger(amount) || amount < 0 || amount > 999999) return res.status(400).json({ error: 'amount must be an integer between 0 and 999999' });
        const cid = req.body && req.body.character_id;
        // All characters: besides the fragments in the base data, also include owned characters (whose fragments are not in the base data yet)
        const ids = cid ? [breakLimit.fragmentIdOf(String(cid))] : [...new Set([...engage.baseItemIds().filter((id) => id.startsWith('Item_Fragment_')), ...[...gacha.ownedIds()].map((id) => breakLimit.fragmentIdOf(id))])];
        ids.forEach((id) => engage.setItemAmount(id, amount));
        console.log(L('admin: フラグメント =', 'admin: fragments ='), amount, cid ? '(' + cid + ')' : '(' + ids.length + L(' 種)', ' kinds)'));
        res.json({ changed: ids.length, status: status() });
    });
    app.post('/admin/api/break_reset', (req, res) => {
        breakLimit.reset((req.body && req.body.character_id) || null);
        console.log(L('admin: 限界突破を戻す', 'admin: break limit reset'), (req.body && req.body.character_id) || L('(全員)', '(all)'));
        res.json({ status: status() });
    });
    // Set the engage materials (Item_Engage_Material_01-06) to the given amount / cancel engagements made on this server
    app.post('/admin/api/engage_materials', (req, res) => {
        const amount = Number(req.body && req.body.amount);
        if (!Number.isInteger(amount) || amount < 0 || amount > 999999) return res.status(400).json({ error: 'amount must be an integer between 0 and 999999' });
        engage.setMaterials(amount);
        console.log(L('admin: エンゲージの素材 =', 'admin: engage materials ='), amount);
        res.json({ status: status() });
    });
    app.post('/admin/api/engage_reset', (req, res) => {
        engage.unengage((req.body && req.body.character_id) || null);
        console.log(L('admin: エンゲージを戻す', 'admin: engage reset'), (req.body && req.body.character_id) || L('(全員)', '(all)'));
        res.json({ status: status() });
    });
    // Character release order (/admin/release_order). Serves data/character_release_order.json with each character's outfit type added
    app.get('/admin/release_order', (req, res) => sendPage(res, 'release_order.html'));
    app.get('/admin/api/release_order', (req, res) => {
        let doc;
        try { doc = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'character_release_order.json'), 'utf8')); } catch (e) {
            return res.status(404).json({ error: L('data/character_release_order.json がありません', 'data/character_release_order.json is missing') });
        }
        let meta = {};
        try { meta = masterData.listMeta(); } catch (e) { /* no master CSV: no outfit types */ }
        doc.characters.forEach((c) => { const m = meta[c.id]; c.variant = m ? m.variant : ''; c.variantKey = m ? m.variantKey : ''; c.icon = fs.existsSync(iconFile(c.id)); });
        const g = doc.characters.filter((c) => c.global);
        doc.lastGlobal = g.length ? g[g.length - 1] : null;
        res.json(doc);
    });
    // Icons (already converted to PNG). Missing ones are converted in one batch (tools/extract_image.py --kind icon; one job at a time)
    app.get('/admin/api/release_order/icon/:id', (req, res) => {
        if (!/^Ch\d{9}$/.test(req.params.id)) return res.status(400).end();
        const f = iconFile(req.params.id);
        fs.existsSync(f) ? res.sendFile(f, { maxAge: 0 }) : res.status(404).end();
    });
    app.get('/admin/api/release_order/icons-job', (req, res) => res.json(iconJob || { running: false }));
    app.post('/admin/api/release_order/icons', (req, res) => {
        if (iconJob && iconJob.running) return res.json(iconJob);
        let ids = [];
        try { ids = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'character_release_order.json'), 'utf8')).characters.map((c) => c.id); } catch (e) { /* none */ }
        const names = ids.filter((id) => !fs.existsSync(iconFile(id))).map((id) => 'default_' + id.slice(2));
        iconJob = { running: names.length > 0, total: names.length, done: 0, failed: 0 };
        if (!names.length) return res.json(iconJob);
        const job = iconJob;
        const child = spawn(PYTHON, [path.join(__dirname, '..', 'tools', 'extract_image.py'), '--kind', 'icon', ...names], { env: { ...process.env, PYTHONIOENCODING: 'utf-8' } });
        let buf = '';
        const feed = (d) => {
            buf += d;
            let i;
            while ((i = buf.indexOf('\n')) >= 0) {
                const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
                const m = line.match(/^PROGRESS (\d+)\//); if (m) job.done = Number(m[1]);
                if (line.startsWith('ERROR ')) job.failed++;
            }
        };
        child.stdout.on('data', feed); child.stderr.on('data', feed);
        child.on('error', (e) => { job.running = false; job.error = e.message; });
        child.on('close', () => { job.running = false; });
        res.json(job);
    });
    require('./viewer')(app); // Character viewer (/admin/viewer)
    app.post('/admin/api/reset', (req, res) => {
        state.reset();
        console.log(L('admin: 状態を初期化', 'admin: state reset'));
        res.json({ reset: true, status: status() });
    });
};
