// Oracle Liberator: oracle selection per stage and stage exploration (expeditions).
//   POST /v1/oracle_liberator/update                     {}
//     { oracle_liberator_stage_expedition_list, oracle_liberator_stamina_expedition, oracle_liberator_into_list }
//   POST /v1/oracle_liberator/select_oracle              { stage_id, oracle_effect_id }  -> { oracle_liberator_into }
//   POST /v1/oracle_liberator/reset_oracle               { stage_id }                    -> []
//   POST /v1/oracle_liberator/start_stage_exploration    { stage_id, master_character_ids } -> { oracle_liberator_stage_expedition }
//   POST /v1/oracle_liberator/stop_stage_exploration     { stage_id }  -> { received_count, player_all_asset, item_format_list, present_item_format_list }
//   POST /v1/oracle_liberator/restart_stage_exploration  { stage_id, master_character_ids }
//     -> { oracle_liberator_stage_expedition, received_count, player_all_asset, item_format_list, present_item_format_list }
//   POST /v1/oracle_liberator/receive_reward             {}
//     -> { receive_reward_stamina_count, receive_reward_stage_list, oracle_liberator_stamina_expedition,
//          oracle_liberator_stage_expedition_list, player_all_asset, item_format_list, present_item_format_list }
//   (shapes: OracleLiberator*Api in the client)
// State: state.oracle = { stages: { stage ID: { oracle: selected main oracle effect ID, members: [character IDs], start: unix time } } }
//
// Rules:
//   - stages and their oracles: OracleLiberator/OracleLiberator.csv (StageID -> QuestID, OracleEffectGroupID, ExploreMember, ExploreRewardTableId)
//     and OracleEffectGroup.csv. The battles themselves are ordinary quests (Quest/OracleLiberatorQuest.csv, quest type 18) in lib/quest.js;
//     the client applies the selected oracle's restrictions and battle effects by itself.
//   - exploring is possible on cleared stages. One character can explore only one stage at a time
//     (LegendServer by FlyGame91 (AGPL-3.0) found no duplicates across stages in real data).
//   - time for one exploration = GroundRule OracleLiberator_ExploreLap (43200 s) × (ExploreMember − members + 1)
//     (OracleLiberatorUseCase.GetExploreRequiredTime in the client; 12 h with a full party of 12, 144 h with one character).
//     Completed count = elapsed time / required time (GetCompleteExploreCount), elapsed time capped at OracleLiberator_ExploreReceiveLimit (604800 s).
//   - receivable_count of each expedition is the completed count not yet received; the client shows their sum (GetReceivableRewardCount).
//   - each completed exploration draws ExploreRewardTableId once (Reward_OracleLiberatorExplore_01: tenmei runes etc.).
//     After receiving, the start time moves forward by the received laps (the remainder keeps counting).
//   - the stamina expedition (oracle_liberator_stamina_expedition) has no master data and its rules are unknown: always 0 here.
const state = require('./state');
const { L } = require('./lang');
const inventory = require('./inventory');

const nowSec = () => Math.floor(Date.now() / 1000);
// "2025-01-01T00:00:00.000000Z" (format of the real response, as recorded by LegendServer)
const iso = (sec) => new Date(sec * 1000).toISOString().replace(/\.(\d{3})Z$/, '.$1000Z');

let cache = null;
function tables() {
    if (cache) return cache;
    const T = (f) => require('./shop').readTable(f);
    const stage = {}; for (const r of T('OracleLiberator/OracleLiberator.csv')) stage[r.StageID] = r;
    const effect = {}; for (const r of T('OracleLiberator/OracleEffectGroup.csv')) effect[r.OracleEffectID] = r;
    cache = { stage, effect };
    return cache;
}
const rule = (name, def) => inventory.ruleNum(name, def);

function load() {
    const s = state.load();
    s.oracle = s.oracle || { stages: {} };
    return s.oracle;
}
const cleared = (questId) => require('./quest').userQuest(questId).TotalClearCount > 0;

// Seconds for one exploration with n members
function lapSeconds(stageId, n) {
    const st = tables().stage[stageId];
    return rule('OracleLiberator_ExploreLap', 43200) * (Number(st.ExploreMember) - n + 1);
}
// Completed explorations not yet received
function completed(stageId, x) {
    if (!x || !x.start || !(x.members || []).length) return 0;
    const elapsed = Math.min(Math.max(0, nowSec() - x.start), rule('OracleLiberator_ExploreReceiveLimit', 604800));
    return Math.floor(elapsed / lapSeconds(stageId, x.members.length));
}
const expedition = (id, x) => ({ stage_id: Number(id), master_character_ids: x.members || [], start_at: iso(x.start), receivable_count: completed(id, x) });
const staminaExpedition = () => ({ next_reward_stamina: 0, available_rewards: 0, weekly_earned_rewards: 0 });

function view() {
    const o = load();
    const exp = [];
    const into = [];
    for (const [id, x] of Object.entries(o.stages)) {
        if (x.start && (x.members || []).length) exp.push(expedition(id, x));
        if (x.oracle) into.push({ stage_id: Number(id), selected_main_oracle_effect_id: x.oracle });
    }
    return { oracle_liberator_stage_expedition_list: exp, oracle_liberator_stamina_expedition: staminaExpedition(), oracle_liberator_into_list: into };
}

// Grant the completed explorations of a stage. Moves the start time forward (to now when capped)
function collect(id, x, acc, items) {
    const n = completed(id, x);
    if (!n) return 0;
    const reward = require('./reward');
    const list = reward.roll(tables().stage[id].ExploreRewardTableId, n);
    inventory.grant(list, acc);
    items.push(...list);
    const lap = lapSeconds(id, x.members.length);
    const capped = nowSec() - x.start > rule('OracleLiberator_ExploreReceiveLimit', 604800);
    x.start = capped ? nowSec() : x.start + n * lap;
    return n;
}

// Check a stage and a party for exploration
function checkParty(id, ids) {
    const st = tables().stage[id];
    if (!st) return L('ステージがありません: ', 'No such stage: ') + id;
    if (!cleared(st.QuestID)) return L('未クリアのステージです: ', 'Stage not cleared: ') + id;
    const list = Array.isArray(ids) ? ids.map(String) : [];
    if (!list.length || list.length > Number(st.ExploreMember)) return L(`探索の人数が正しくありません(1〜${st.ExploreMember} 人)`, `Invalid number of members (1-${st.ExploreMember})`);
    if (new Set(list).size !== list.length) return L('同じキャラが重複しています', 'Duplicate characters');
    const owned = require('./gacha').ownedIds();
    const missing = list.filter((c) => !owned.has(c));
    if (missing.length) return L('所持していないキャラです: ', 'Characters not owned: ') + missing.join(', ');
    const busy = Object.entries(load().stages).filter(([k, x]) => String(k) !== String(id) && x.start).flatMap(([k, x]) => (x.members || []).filter((c) => list.includes(c)).map((c) => `${c}@${k}`));
    if (busy.length) return L('ほかのステージを探索中のキャラです: ', 'Characters exploring another stage: ') + busy.join(', ');
    return null;
}

module.exports = function register(app) {
    const body = (req) => (req.body && typeof req.body === 'object' ? req.body : {});
    const fail = (res, ep, msg) => { console.log('oracle_liberator/' + ep + ':', msg); return res.status(400).json({ error: msg }); };
    const assetOf = (acc) => inventory.assetOf(acc);

    app.all('/v1/oracle_liberator/update', (req, res) => res.json({ result: view() }));

    app.all('/v1/oracle_liberator/select_oracle', (req, res) => {
        const b = body(req);
        const id = String(Number(b.stage_id));
        const st = tables().stage[id];
        const e = tables().effect[String(b.oracle_effect_id)];
        if (!st) return fail(res, 'select_oracle', L('ステージがありません: ', 'No such stage: ') + b.stage_id);
        if (!e || e.OracleEffectGroupID !== st.OracleEffectGroupID) return fail(res, 'select_oracle', L('このステージのオラクルではありません: ', 'Not an oracle of this stage: ') + b.oracle_effect_id);
        const o = load();
        o.stages[id] = { ...(o.stages[id] || {}), oracle: Number(b.oracle_effect_id) };
        state.save();
        console.log(`oracle_liberator/select_oracle: ${L('ステージ', 'stage')} ${id} ← ${b.oracle_effect_id}`);
        res.json({ result: { oracle_liberator_into: { stage_id: Number(id), selected_main_oracle_effect_id: Number(b.oracle_effect_id) } } });
    });

    app.all('/v1/oracle_liberator/reset_oracle', (req, res) => {
        const id = String(Number(body(req).stage_id));
        const o = load();
        if (o.stages[id]) delete o.stages[id].oracle;
        state.save();
        console.log(`oracle_liberator/reset_oracle: ${L('ステージ', 'stage')} ${id}`);
        res.json({ result: [] });
    });

    app.all('/v1/oracle_liberator/start_stage_exploration', (req, res) => {
        const b = body(req);
        const id = String(Number(b.stage_id));
        const err = checkParty(id, b.master_character_ids);
        if (err) return fail(res, 'start_stage_exploration', err);
        const o = load();
        if (o.stages[id] && o.stages[id].start) return fail(res, 'start_stage_exploration', L('探索中のステージです: ', 'Stage already exploring: ') + id);
        o.stages[id] = { ...(o.stages[id] || {}), members: b.master_character_ids.map(String), start: nowSec() };
        state.save();
        console.log(`oracle_liberator/start_stage_exploration: ${L('ステージ', 'stage')} ${id} ${o.stages[id].members.length}${L('人', ' members')} (${lapSeconds(id, o.stages[id].members.length) / 3600}h)`);
        res.json({ result: { oracle_liberator_stage_expedition: expedition(id, o.stages[id]) } });
    });

    app.all('/v1/oracle_liberator/stop_stage_exploration', (req, res) => {
        const id = String(Number(body(req).stage_id));
        const o = load();
        const x = o.stages[id];
        if (!x || !x.start) return fail(res, 'stop_stage_exploration', L('探索中ではありません: ', 'Not exploring: ') + id);
        const acc = inventory.newAsset();
        const items = [];
        const n = collect(id, x, acc, items);
        delete x.start;
        delete x.members;
        state.save();
        console.log(`oracle_liberator/stop_stage_exploration: ${L('ステージ', 'stage')} ${id} ${L('受取', 'received')} ${n}`);
        res.json({ result: { received_count: n, player_all_asset: assetOf(acc), item_format_list: items, present_item_format_list: [] } });
    });

    app.all('/v1/oracle_liberator/restart_stage_exploration', (req, res) => {
        const b = body(req);
        const id = String(Number(b.stage_id));
        const err = checkParty(id, b.master_character_ids);
        if (err) return fail(res, 'restart_stage_exploration', err);
        const o = load();
        const x = o.stages[id] || {};
        const acc = inventory.newAsset();
        const items = [];
        const n = x.start ? collect(id, x, acc, items) : 0;
        o.stages[id] = { ...x, members: b.master_character_ids.map(String), start: nowSec() };
        state.save();
        console.log(`oracle_liberator/restart_stage_exploration: ${L('ステージ', 'stage')} ${id} ${o.stages[id].members.length}${L('人', ' members')} ${L('受取', 'received')} ${n}`);
        res.json({ result: { oracle_liberator_stage_expedition: expedition(id, o.stages[id]), received_count: n, player_all_asset: assetOf(acc), item_format_list: items, present_item_format_list: [] } });
    });

    app.all('/v1/oracle_liberator/receive_reward', (req, res) => {
        const o = load();
        const acc = inventory.newAsset();
        const items = [];
        const got = [];
        for (const [id, x] of Object.entries(o.stages)) {
            if (!x.start) continue;
            const n = collect(id, x, acc, items);
            if (n) got.push({ stage_id: Number(id), received_count: n });
        }
        state.save();
        console.log(`oracle_liberator/receive_reward: ${got.map((g) => `${g.stage_id}×${g.received_count}`).join(', ') || L('なし', 'none')}`);
        const v = view();
        res.json({
            result: {
                receive_reward_stamina_count: 0,
                receive_reward_stage_list: got,
                oracle_liberator_stamina_expedition: v.oracle_liberator_stamina_expedition,
                oracle_liberator_stage_expedition_list: v.oracle_liberator_stage_expedition_list,
                player_all_asset: assetOf(acc),
                item_format_list: items,
                present_item_format_list: []
            }
        });
    });
};
module.exports.view = view;
