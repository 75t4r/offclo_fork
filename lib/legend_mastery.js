// Legend mastery: legend enhancement (node tree), tenmei enhancement and master enhancement.
//   POST /v1/legend_mastery/enhance_legend  { legend_enhance_list: [{ legend_mastery_group_id, legend_mastery_node_id, update_level }] }
//     response { update_character_info, legend_enhance_info_list: [{ legend_mastery_group_id, legend_mastery_node_id, legend_mastery_node_level }], player_all_asset }
//   POST /v1/legend_mastery/enhance_tenmei  { tenmei_enhance_group_id, tenmei_enhance_level }
//     response { update_character_info, tenmei_enhance_info: { tenmei_mastery_group_id, tenmei_mastery_level }, player_all_asset }
//   POST /v1/legend_mastery/enhance_master  { master_enhance_level }
//     response { update_character_info, master_enhance_info: { master_mastery_level }, player_all_asset }
//   (request / response shapes: LegendEnhanceApi / TenmeiEnhanceApi / MasterEnhanceApi in the client)
// Levels are saved in state.legendMastery ({ legend: { "group|node": level }, tenmei: { group: level }, master: level })
// and overlaid on legend_mastery_list in load_user_data (the higher of the base data and the saved level wins).
//
// Effects on character stats (overlaid on character rows by apply()):
//   - legend: LegendMastery/LegendMastery.csv (group, node) -> LegendMasteryEffectID -> LegendMasteryEffect.csv
//     Applies when CharacterType is 1 (main) / 2 (support) / 5 (both) and SoldierType is the character's or 98 (all).
//     Value: LegendMasteryEffectValueLv<node level> (%). BasicStatusType (client enum): 1 = Hp, 8 = Attack & Magic, 9 = Defence & Resist.
//     Main characters get it in StatusList.LegendMasteryPercent, support characters in LegendMasteryStatusPercent.
//   - tenmei: TenmeiMasteryGroup.csv (group = the character's TenmeiType / TenmeiType2, level) -> PowerUpValue,
//     added to PhysicalAttack and MagicalAttack of StatusList.TenmeiMasteryEnhancementUpStatus (main characters only; both types add up).
//   - master: no stat effect (MasterMastery.csv AllStatsBoost is empty).
// Other effects of master enhancement: masterEffect(column) = the column of MasterMastery.csv summed over the levels reached
// (client: LegendMasteryUseCase.GetUserMasterMasteryEffectValue)
//   - DailyItem_Ticket_Gold_EX: treasure keys sent to the present box every day (lib/present.js)
//   - Up*SubQuestLimit / Up*SubAdversaryQuestLimit: daily clear limit of sub-quests (the client adds it itself; lib/quest.js bulk skip)
//   - Up*SkipLimit: weekly skip limits (checked only by the client)
// Costs are the price of each level, summed from the current level + 1 to the requested level:
//   - legend: LegendMastery.csv LegendMasteryRequestGroupID -> LegendMasteryRequestGroup.csv (LegendRuneAmount of Item_rune_legend_01 + GoldAmount)
//   - tenmei: TenmeiMasteryGroup.csv ItemAmount of the group's item (TenmeiMastery.csv itemID)
//   - master: MasterMastery.csv MasterRuneAmount of Item_rune_master_01 + GoldAmount
//     (real-server record: Lv2 -> Lv3 used 100 runes and 1,500,000 gold = the Lv3 row)
// The stat formulas and the per-level cost were cross-checked with LegendServer by FlyGame91 (AGPL-3.0), which compared them with real data.
const state = require('./state');
const { L } = require('./lang');
const masterData = require('./master');
const inventory = require('./inventory');
const battlePower = require('./battle_power');

const clone = (o) => JSON.parse(JSON.stringify(o));
const readTable = (f) => require('./shop').readTable(f);
const LEGEND_RUNE = 'Item_rune_legend_01';
const MASTER_RUNE = 'Item_rune_master_01';
const GOLD = 'Item_Currency_Gold';
const STAT_OF = { 1: ['Hp'], 8: ['PhysicalAttack', 'MagicalAttack'], 9: ['PhysicalDefence', 'MagicalDefence'] };

let cache = null;
function tables() {
    if (cache) return cache;
    const node = {}; for (const r of readTable('LegendMastery/LegendMastery.csv')) node[r.LegendMasteryGroupID + '|' + r.LegendMasteryNodeID] = r;
    const effect = {}; for (const r of readTable('LegendMastery/LegendMasteryEffect.csv')) effect[r.LegendMasteryEffectID] = r;
    const legendCost = {}; for (const r of readTable('LegendMastery/LegendMasteryRequestGroup.csv')) legendCost[r.LegendMasteryRequestGroupID + '|' + r.LegendMasteryLv] = { rune: Number(r.LegendRuneAmount) || 0, gold: Number(r.GoldAmount) || 0 };
    const premise = {}; for (const r of readTable('LegendMastery/LegendMasteryRequestNode.csv')) premise[r.LegendMasteryNodeID] = String(r.PremiseReleaseNode || '').split(/\s+/).filter(Boolean);
    const tenmeiItem = {}; for (const r of readTable('LegendMastery/TenmeiMastery.csv')) tenmeiItem[r.TenmeiMasteryGroup] = r.itemID;
    const tenmei = {}; const tenmeiMax = {};
    for (const r of readTable('LegendMastery/TenmeiMasteryGroup.csv')) {
        tenmei[r.TenmeiMasteryGroup + '|' + r.TenmeiMasteryLevel] = { amount: Number(r.ItemAmount) || 0, power: Number(r.PowerUpValue) || 0 };
        tenmeiMax[r.TenmeiMasteryGroup] = Math.max(tenmeiMax[r.TenmeiMasteryGroup] || 0, Number(r.TenmeiMasteryLevel));
    }
    const master = {}; const masterRows = readTable('LegendMastery/MasterMastery.csv');
    for (const r of masterRows) master[r.MasterMasteryLevel] = { rune: Number(r.MasterRuneAmount) || 0, gold: Number(r.GoldAmount) || 0 };
    cache = { node, effect, legendCost, premise, tenmeiItem, tenmei, tenmeiMax, master, masterRows, masterMax: Math.max(0, ...Object.keys(master).map(Number)) };
    return cache;
}

// legend_mastery_list of the base data (public/v1/user/load_user_data.json)
let baseCache = null;
function baseList() {
    if (baseCache) return baseCache;
    let b = {};
    try { b = JSON.parse(require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'v1', 'user', 'load_user_data.json'), 'utf8').replace(/^﻿/, '')).result.legend_mastery_list || {}; } catch (e) { /* no base data */ }
    baseCache = b;
    return b;
}

// Current levels (base data and saved state merged)
function levels() {
    const b = baseList();
    const s = (state.load().legendMastery) || {};
    const legend = {};
    for (const e of b.legend_enhance_info_list || []) legend[e.legend_mastery_group_id + '|' + e.legend_mastery_node_id] = Number(e.legend_mastery_node_level) || 0;
    for (const [k, v] of Object.entries(s.legend || {})) legend[k] = Math.max(legend[k] || 0, v);
    const tenmei = {};
    for (const e of b.tenmei_enhance_info_list || []) tenmei[e.tenmei_mastery_group_id] = Number(e.tenmei_mastery_level) || 0;
    for (const [k, v] of Object.entries(s.tenmei || {})) tenmei[k] = Math.max(tenmei[k] || 0, v);
    const master = Math.max(Number((b.master_enhance_info || {}).master_mastery_level) || 0, Number(s.master) || 0);
    return { legend, tenmei, master, hasMasterRow: !!b.master_enhance_info };
}

// ---- stats ----
function legendPercent(id, isMain, lv) {
    const out = masterData.zeroStat();
    const row = masterData.tables().chars[id];
    if (!row) return out;
    const soldier = String(row[10] || '');
    const t = tables();
    for (const [key, level] of Object.entries(lv.legend)) {
        if (!level) continue;
        const n = t.node[key];
        const e = n && t.effect[n.LegendMasteryEffectID];
        if (!e) continue;
        const ct = String(e.CharacterType);
        if (!(ct === '5' || ct === (isMain ? '1' : '2'))) continue;
        if (String(e.SoldierType) !== '98' && String(e.SoldierType) !== soldier) continue;
        const v = Number(e['LegendMasteryEffectValueLv' + Math.min(5, level)]) || 0;
        for (const k of STAT_OF[e.BasicStatusType] || []) out[k] += v;
    }
    return out;
}
function tenmeiStatus(id, lv) {
    const out = masterData.zeroStat();
    const row = masterData.tables().chars[id];
    if (!row) return out;
    let v = 0;
    for (const type of [row[7], row[8]]) {
        if (!type || !lv.tenmei[type]) continue;
        v += (tables().tenmei[type + '|' + lv.tenmei[type]] || {}).power || 0;
    }
    out.PhysicalAttack = v;
    out.MagicalAttack = v;
    return out;
}
const sameStat = (a, b) => masterData.STATS.every((k) => ((a || {})[k] || 0) === ((b || {})[k] || 0));

// Overlay the legend / tenmei parts on a character row and recompute totals and combat power
function apply(c) {
    if (!c || !c.StatusList) return c;
    const info = masterData.characterInfo(c.master_character_id);
    if (!info) return c;
    const lv = levels();
    const pctKey = info.isMain ? 'LegendMasteryPercent' : 'LegendMasteryStatusPercent';
    const pct = legendPercent(c.master_character_id, info.isMain, lv);
    const ten = info.isMain ? tenmeiStatus(c.master_character_id, lv) : null;
    const sl0 = c.StatusList;
    if (sameStat(sl0[pctKey], pct) && (!ten || sameStat(sl0.TenmeiMasteryEnhancementUpStatus, ten))) return c;
    const out = clone(c);
    const sl = out.StatusList;
    sl[pctKey] = { ...(sl[pctKey] || masterData.zeroStat()), ...Object.fromEntries(masterData.STATS.map((k) => [k, pct[k]])) };
    if (ten) sl.TenmeiMasteryEnhancementUpStatus = { ...(sl.TenmeiMasteryEnhancementUpStatus || masterData.zeroStat()), ...Object.fromEntries(masterData.STATS.map((k) => [k, ten[k]])) };
    masterData.STATS.forEach((k) => {
        const part = (name) => (sl[name] && sl[name][k]) || 0;
        const flat = part('TrainingBoardStatusValue') + part('FavorabilityStatus') + part('ClassUpStatus') + part('TenmeiMasteryEnhancementUpStatus');
        const p = part('MemoryBookStatusPercent') + part('TrainingBoardStatusPercent') + part('MasterRankStatusPercent') + part('LegendMasteryPercent') + part('LegendMasteryStatusPercent');
        sl.TotalStatus[k] = Math.floor(((sl.CharacterLevelStatus[k] + sl.CurrentBreakLimitStatus[k] + flat) * (100 + p) + 50) / 100);
    });
    return battlePower.updateRowPower(c, out, info.isMain);
}

// Overlay legend_mastery_list on the load_user_data result
function overlay(result) {
    const lv = levels();
    const legendList = Object.entries(lv.legend).filter(([, v]) => v > 0).map(([k, v]) => {
        const [g, n] = k.split('|').map(Number);
        return { legend_mastery_group_id: g, legend_mastery_node_id: n, legend_mastery_node_level: v };
    });
    return {
        ...result,
        legend_mastery_list: {
            ...(result.legend_mastery_list || {}),
            legend_enhance_info_list: legendList,
            master_enhance_info: lv.master || lv.hasMasterRow ? { master_mastery_level: lv.master } : null,
            tenmei_enhance_info_list: Object.entries(lv.tenmei).filter(([, v]) => v > 0).map(([g, v]) => ({ tenmei_mastery_group_id: Number(g), tenmei_mastery_level: v }))
        }
    };
}

// ---- enhancement ----
const addNeed = (need, id, n) => { if (n > 0) need[id] = (need[id] || 0) + n; };

function enhanceLegend(list) {
    const t = tables();
    const lv = levels();
    const want = {}; // "group|node" -> target level (in request order)
    const need = {};
    for (const e of list || []) {
        const key = Number(e.legend_mastery_group_id) + '|' + Number(e.legend_mastery_node_id);
        const n = t.node[key];
        const to = Number(e.update_level);
        if (!n) return { error: L('レジェンド強化のノードがありません: ', 'No such legend node: ') + key };
        const from = want[key] != null ? want[key] : lv.legend[key] || 0;
        if (!Number.isInteger(to) || to <= from || to > Number(n.NodeLvMAX)) return { error: L(`レベルが正しくありません: ${key} Lv${from} → Lv${to}(上限 ${n.NodeLvMAX})`, `Invalid level: ${key} Lv${from} -> Lv${to} (max ${n.NodeLvMAX})`) };
        // A node opens when one of its premise nodes (same group) has been enhanced (the client also checks)
        const pre = t.premise[n.LegendMasteryNodeID] || [];
        const g = n.LegendMasteryGroupID;
        if (!from && pre.length && !pre.some((p) => (want[g + '|' + p] != null ? want[g + '|' + p] : lv.legend[g + '|' + p] || 0) > 0)) return { error: L('前提のノードが未強化です: ', 'Premise node not enhanced: ') + key };
        for (let l = from + 1; l <= to; l++) {
            const c = t.legendCost[n.LegendMasteryRequestGroupID + '|' + l];
            if (!c) return { error: L('費用が見つかりません: ', 'Cost not found: ') + key + ' Lv' + l };
            addNeed(need, LEGEND_RUNE, c.rune);
            addNeed(need, GOLD, c.gold);
        }
        want[key] = to;
    }
    if (!Object.keys(want).length) return { error: L('強化するノードがありません', 'Nothing to enhance') };
    const used = inventory.consume(need);
    if (used.error) return used;
    const s = state.load();
    s.legendMastery = s.legendMastery || {};
    s.legendMastery.legend = { ...(s.legendMastery.legend || {}), ...want };
    state.save();
    return { need, changed: Object.entries(want).map(([k, v]) => { const [g, n] = k.split('|').map(Number); return { legend_mastery_group_id: g, legend_mastery_node_id: n, legend_mastery_node_level: v }; }) };
}

function enhanceTenmei(group, to) {
    const t = tables();
    const g = String(Number(group));
    const item = t.tenmeiItem[g];
    if (!item) return { error: L('天命強化のグループがありません: ', 'No such tenmei group: ') + group };
    const from = levels().tenmei[g] || 0;
    if (!Number.isInteger(to) || to <= from || to > (t.tenmeiMax[g] || 0)) return { error: L(`レベルが正しくありません: グループ ${g} Lv${from} → Lv${to}(上限 ${t.tenmeiMax[g]})`, `Invalid level: group ${g} Lv${from} -> Lv${to} (max ${t.tenmeiMax[g]})`) };
    const need = {};
    for (let l = from + 1; l <= to; l++) addNeed(need, item, (t.tenmei[g + '|' + l] || {}).amount || 0);
    const used = inventory.consume(need);
    if (used.error) return used;
    const s = state.load();
    s.legendMastery = s.legendMastery || {};
    s.legendMastery.tenmei = { ...(s.legendMastery.tenmei || {}), [g]: to };
    state.save();
    return { need, from, info: { tenmei_mastery_group_id: Number(g), tenmei_mastery_level: to } };
}

function enhanceMaster(to) {
    const t = tables();
    const from = levels().master;
    if (!Number.isInteger(to) || to <= from || to > t.masterMax) return { error: L(`レベルが正しくありません: Lv${from} → Lv${to}(上限 ${t.masterMax})`, `Invalid level: Lv${from} -> Lv${to} (max ${t.masterMax})`) };
    const need = {};
    for (let l = from + 1; l <= to; l++) { addNeed(need, MASTER_RUNE, t.master[l].rune); addNeed(need, GOLD, t.master[l].gold); }
    const used = inventory.consume(need);
    if (used.error) return used;
    const s = state.load();
    s.legendMastery = s.legendMastery || {};
    s.legendMastery.master = to;
    state.save();
    return { need, from, info: { master_mastery_level: to } };
}

// update_character_info: every character (with the new stats), as in the real server's records (TemporaryCharacter, same as CharacterList of load_user_data)
const characterInfo = () => require('./gacha').userResult().CharacterList;
const assets = (need) => ({ AllItemList: Object.keys(need).map(inventory.itemRow) });

module.exports = function register(app) {
    const body = (req) => (req.body && typeof req.body === 'object' ? req.body : {});
    const fail = (res, ep, msg) => { console.log(ep + ':', msg); return res.status(400).json({ error: msg }); };

    app.all('/v1/legend_mastery/enhance_legend', (req, res) => {
        const r = enhanceLegend(body(req).legend_enhance_list);
        if (r.error) return fail(res, 'enhance_legend', r.error);
        console.log('enhance_legend:', r.changed.map((x) => `${x.legend_mastery_group_id}-${x.legend_mastery_node_id} Lv${x.legend_mastery_node_level}`).join(', '));
        res.json({ result: { update_character_info: characterInfo(), legend_enhance_info_list: r.changed, player_all_asset: assets(r.need) } });
    });
    app.all('/v1/legend_mastery/enhance_tenmei', (req, res) => {
        const b = body(req);
        const r = enhanceTenmei(b.tenmei_enhance_group_id, Number(b.tenmei_enhance_level));
        if (r.error) return fail(res, 'enhance_tenmei', r.error);
        console.log(`enhance_tenmei: ${L('グループ', 'group')} ${r.info.tenmei_mastery_group_id} Lv${r.from} → Lv${r.info.tenmei_mastery_level}`);
        res.json({ result: { update_character_info: characterInfo(), tenmei_enhance_info: r.info, player_all_asset: assets(r.need) } });
    });
    app.all('/v1/legend_mastery/enhance_master', (req, res) => {
        const r = enhanceMaster(Number(body(req).master_enhance_level));
        if (r.error) return fail(res, 'enhance_master', r.error);
        console.log(`enhance_master: Lv${r.from} → Lv${r.info.master_mastery_level}`);
        res.json({ result: { update_character_info: characterInfo(), master_enhance_info: r.info, player_all_asset: assets(r.need) } });
    });
};
module.exports.apply = apply;
module.exports.overlay = overlay;
module.exports.levels = levels;
// Sum of a MasterMastery.csv column over the levels up to the current master enhancement level
module.exports.masterEffect = (column) => {
    const lv = levels().master;
    return tables().masterRows.filter((r) => Number(r.MasterMasteryLevel) <= lv).reduce((a, r) => a + (Number(r[column]) || 0), 0);
};
