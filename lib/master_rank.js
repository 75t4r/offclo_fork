// Master rank: releasing jewel costs (ReleaseJewelApi).
//   POST /v1/master_rank/release_jewel  { master_cost_id_list: ["Master_Rank_02_Cost_01", ...] }
//     response { user_data, target_cost_id_list, before_master_rank, after_master_rank, master_rank_data,
//                player_all_items: { AllItemList }, mission_progress_list, limited_mission_progress_list, userCharacterList }
// Completed cost IDs are saved in state.masterRank ({ completed: [cost ID], releasedAt: { jewel ID: unix time } })
// and overlaid on master_rank_data and UserData.master_rank of load_user_data.
//
// Rules (from the real data of an account at master rank 2):
//   - a jewel is released when all of its costs are completed; the master rank is the number of released jewels
//     (Master_Rank_01 1/1 and Master_Rank_02 42/42 released -> rank 2)
//   - costs of later jewels can be completed in any order before the earlier jewels are released (Master_Rank_03 8/14, Master_Rank_04 14/38)
//   - completed_count is the number of completed costs; master_rank_data.master_rank equals UserData.master_rank
//   - the cost of each cost ID is RequiredCost in MasterRank/MasterRankCost.csv ("Item:Item_xxx x100")
// Effects of the master rank (MasterRank/MasterRankBonus.csv) are the sum of the rows up to the current rank,
// as MasterRankUseCase.GetTotalMasterRankBonus in the client does:
//   character level cap (lib/inventory.js), daily stamina items (lib/present.js), fragment receive limit (lib/growth.js),
//   and AllStatsBoost (% to all stats, from rank 16) in StatusList.MasterRankStatusPercent (apply() below).
// The client only opens master ranks at player rank 100; the server does not check it.
// The response shape follows LegendServer by FlyGame91 (AGPL-3.0), which was compared with a real response.
const state = require('./state');
const { L } = require('./lang');
const masterData = require('./master');
const inventory = require('./inventory');
const battlePower = require('./battle_power');

const clone = (o) => JSON.parse(JSON.stringify(o));
const nowSec = () => Math.floor(Date.now() / 1000);

let cache = null;
function tables() {
    if (cache) return cache;
    const cost = {};
    for (const r of require('./shop').readTable('MasterRank/MasterRankCost.csv')) cost[r.CostId] = { jewel: r.MasterRankId, need: inventory.parseCost(r.RequiredCost) };
    cache = { cost };
    return cache;
}

// master_rank_data of the base data (public/v1/user/load_user_data.json)
let baseCache = null;
function baseData() {
    if (baseCache) return baseCache;
    let b = null;
    try { b = JSON.parse(require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'v1', 'user', 'load_user_data.json'), 'utf8').replace(/^﻿/, '')).result.master_rank_data; } catch (e) { /* no base data */ }
    baseCache = b || { master_rank: 0, completed: false, jewel_list: [] };
    return baseCache;
}

// Current master_rank_data (base data and saved state merged)
function data() {
    const s = state.load().masterRank || {};
    const done = new Set(s.completed || []);
    const at = s.releasedAt || {};
    const list = baseData().jewel_list.map((j) => {
        const costs = j.release_cost_list.map((c) => ({ ...c, completed: !!c.completed || done.has(c.cost_id) }));
        const all = costs.length > 0 && costs.every((c) => c.completed);
        return { ...j, released: !!j.released || all, released_at: j.released_at || (all ? at[j.jewel_id] || null : null), completed_count: costs.filter((c) => c.completed).length, release_cost_list: costs };
    });
    const rank = list.filter((j) => j.released).length;
    return { ...baseData(), master_rank: Math.max(baseData().master_rank || 0, rank), completed: list.length > 0 && list.every((j) => j.released), jewel_list: list };
}
const rank = () => data().master_rank;

// Total of MasterRankBonus.csv up to the rank
const bonusTotal = (col, r = rank()) => inventory.tables().rankBonus.filter((x) => Number(x.MasterRank) <= r).reduce((a, x) => a + (Number(x[col]) || 0), 0);

// Overlay MasterRankStatusPercent (AllStatsBoost) on a character row and recompute totals and combat power
function apply(c) {
    if (!c || !c.StatusList) return c;
    const info = masterData.characterInfo(c.master_character_id);
    if (!info) return c;
    const v = bonusTotal('AllStatsBoost');
    const cur = c.StatusList.MasterRankStatusPercent || {};
    if (masterData.STATS.every((k) => (cur[k] || 0) === v)) return c;
    const out = clone(c);
    const sl = out.StatusList;
    sl.MasterRankStatusPercent = { ...(sl.MasterRankStatusPercent || masterData.zeroStat()), ...Object.fromEntries(masterData.STATS.map((k) => [k, v])) };
    masterData.STATS.forEach((k) => {
        const part = (name) => (sl[name] && sl[name][k]) || 0;
        const flat = part('TrainingBoardStatusValue') + part('FavorabilityStatus') + part('ClassUpStatus') + part('TenmeiMasteryEnhancementUpStatus');
        const p = part('MemoryBookStatusPercent') + part('TrainingBoardStatusPercent') + part('MasterRankStatusPercent') + part('LegendMasteryPercent') + part('LegendMasteryStatusPercent');
        sl.TotalStatus[k] = Math.floor(((sl.CharacterLevelStatus[k] + sl.CurrentBreakLimitStatus[k] + flat) * (100 + p) + 50) / 100);
    });
    return battlePower.updateRowPower(c, out, info.isMain);
}

// Overlay master_rank_data and UserData.master_rank on the load_user_data result
function overlay(result) {
    const d = data();
    return { ...result, master_rank_data: d, UserData: { ...(result.UserData || {}), master_rank: d.master_rank } };
}

// Complete the given costs. Already completed ones are skipped (no cost)
function release(ids) {
    const t = tables();
    const before = data();
    const doneNow = new Set(before.jewel_list.flatMap((j) => j.release_cost_list.filter((c) => c.completed).map((c) => c.cost_id)));
    const targets = [];
    const need = {};
    for (const id of ids || []) {
        const c = t.cost[id];
        if (!c) return { error: L('マスターランクのコストがありません: ', 'No such master rank cost: ') + id };
        if (doneNow.has(id) || targets.includes(id)) continue;
        targets.push(id);
        for (const [item, n] of Object.entries(c.need)) need[item] = (need[item] || 0) + n;
    }
    if (!targets.length) return { error: L('解放できるコストがありません', 'Nothing to release') };
    const used = inventory.consume(need);
    if (used.error) return used;
    const s = state.load();
    s.masterRank = s.masterRank || {};
    s.masterRank.completed = [...new Set([...(s.masterRank.completed || []), ...targets])];
    s.masterRank.releasedAt = s.masterRank.releasedAt || {};
    state.save();
    // Record the release time of jewels that became released now
    const after = data();
    for (const j of after.jewel_list) if (j.released && !j.released_at) s.masterRank.releasedAt[j.jewel_id] = nowSec();
    state.save();
    return { targets, need, before: before.master_rank, after: data().master_rank };
}

module.exports = function register(app) {
    app.all('/v1/master_rank/release_jewel', (req, res) => {
        const b = req.body && typeof req.body === 'object' ? req.body : {};
        const r = release(b.master_cost_id_list);
        if (r.error) { console.log('release_jewel:', r.error); return res.status(400).json({ error: r.error }); }
        console.log(`release_jewel: ${r.targets.join(', ')} ${L('マスターランク', 'master rank')} ${r.before} → ${r.after}`);
        const u = require('./gacha').userResult();
        res.json({
            result: {
                user_data: u.UserData,
                target_cost_id_list: r.targets,
                before_master_rank: r.before,
                after_master_rank: r.after,
                master_rank_data: u.master_rank_data,
                player_all_items: { EquipmentList: [], amulet_list: [], AllItemList: Object.keys(r.need).map(inventory.itemRow) },
                mission_progress_list: [],
                limited_mission_progress_list: [],
                userCharacterList: u.CharacterList
            }
        });
    });
};
module.exports.rank = rank;
module.exports.data = data;
module.exports.apply = apply;
module.exports.overlay = overlay;
