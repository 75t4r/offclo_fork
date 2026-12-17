// Legeroku (board game): roll dice, move along the board and receive the rewards of the spaces.
//   POST /v1/board_game/update                  { master_board_game_id }
//     -> { boardGame, boardGameDailyRolledCountList, fragmentReceiveCountIncrease, boardGameEffectEventList }
//   POST /v1/board_game/roll                    { master_board_game_id, roll_type, master_item_id, limited_dice_number }
//     -> { boardGame, boardGameDailyRolledCount, fragmentReceiveCountIncrease, boardGameResultValueObjectList,
//          boardGameRewardReceiptHistoryList, player_all_asset, newReceiveGaugeRewardList, boardGameEffectEventList,
//          auto_sell_item_list, MissionProgressList, limited_mission_progress_list }
//   GET  /v1/board_game/reward_receipt_history?master_board_game_id=  -> { boardGameRewardReceiptHistoryList }
//   (shapes: BoardGame*Api in the client. LegendServer by FlyGame91 (AGPL-3.0) has only stubs of these)
// State: state.boardGame = { games: { board game ID: { position, totalDice, totalRolled, daily: { day, dice, rolled, byType: {type: n} },
//                                                      double: remaining doubled rewards, history: [...] } }, fragment: { day, n } }
//
// Rules (from the client, BoardGameUseCase, and the master data; what the client does not show is a guess):
//   - the board game is open between Start and End of BoardGame/BoardGameData.csv (lib/event_schedule.js can hold a past one again).
//   - roll_type: "Regular" | "Limited" | "RegularGem" | "LimitedGem" (LegerokuDefine.RollType; 0..3 in boardGameDailyRolledCount).
//     Regular: free while today's Regular rolls < GroundRule Regular_Dice_Receive_Today_Receivable_Count (3) + the DAILY_DICE_ADD
//              campaigns (GetUserFreeRegularDiceNum), otherwise one regular dice item (RegularItemId). The number is random 1..6.
//     Limited: the same with Limited_Dice_Receive_Today_Receivable_Count (0) and LimitedItemId; the number is limited_dice_number (1..6).
//     RegularGem / LimitedGem: pay free gems by RegularDiceBuySetting / LimitedDiceBuySetting (cost by today's count of that type).
//   - the board is BoardGameDetailData (Index 1..24, Index 1 = start). Passing or reaching the start gives the start space's reward.
//     total_dice_num / daily_dice_num = squares moved; BoardGameTotalReward gives its reward when total_dice_num reaches BoardGamePoint.
//   - space events (BoardGameEventData.InvokedEventType): 1 start (reward) / 2 item (reward) / 3 one more character story fragment
//     receipt today / 5 roll once more (an extra result) / 6 gold (reward) / 7 the next reward is doubled (UniqueValue: rate, count) /
//     8 warp to a random space other than start, roll again, warp and double (the warp event's stopMassIndex is the destination:
//     the client moves the piece there; the destination's event follows) / 9 one of the events in UniqueValue at random.
//   - campaigns (BoardGameCampaign, CampaignContent): 1 rewards × ContentFixedValue / 2 free rolls + ContentFixedValue /
//     3 a 6 gives ContentFixedValue regular dice.
const state = require('./state');
const { L } = require('./lang');
const inventory = require('./inventory');

const ROLL_TYPES = { Regular: 0, Limited: 1, RegularGem: 2, LimitedGem: 3 };
const T = (f) => require('./shop').readTable(f);
const JST = 9 * 3600 * 1000;
const today = () => new Date(Date.now() + JST).toISOString().slice(0, 10);
const nowSec = () => Math.floor(Date.now() / 1000);
const crypto = require('crypto');
// Gem rolls (RegularGem / LimitedGem) go through the payment flow like gem gachas: the client (BoardGameRollApi with
// isPayment) ignores the roll response itself; it takes "payment start" (status: start, paymentId) there and reads the
// result from the following /v1/payment/update_use_currency. paymentId -> roll result.
const pendingPayments = {};
const playerId = () => { try { return JSON.parse(require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'v1', 'user', 'load_user_data.json'), 'utf8')).result.UserData.id; } catch (e) { return 0; } };

function master(id) {
    const game = T('BoardGame/BoardGameData.csv').find((r) => r.BoardGameId === id);
    if (!game) return null;
    const board = T('BoardGame/BoardGameDetailData.csv').filter((r) => r.BoardGameId === id).sort((a, b) => Number(a.Index) - Number(b.Index));
    const events = {}; for (const r of T('BoardGame/BoardGameEventData.csv')) events[r.InvokedEventId] = r;
    const totals = T('BoardGame/BoardGameTotalReward.csv').filter((r) => r.BoardGameId === id).map((r) => ({ point: Number(r.BoardGamePoint), reward: r.RewardId })).sort((a, b) => a.point - b.point);
    return { game, board, events, totals };
}
const isOpen = (game, now = Date.now()) => inventory.parseJst(game.Start) <= now && now <= inventory.parseJst(game.End);
function campaigns(content) {
    const now = Date.now();
    return T('BoardGame/BoardGameCampaign.csv').filter((r) => Number(r.CampaignContent) === content && r.Start && inventory.parseJst(r.Start) <= now && now <= inventory.parseJst(r.End));
}
const campaignSum = (content) => campaigns(content).reduce((a, r) => a + (Number(r.ContentFixedValue) || 0), 0);

function record(id) {
    const s = state.load();
    s.boardGame = s.boardGame || { games: {} };
    const g = s.boardGame.games[id] = s.boardGame.games[id] || { position: 1, totalDice: 0, totalRolled: 0, double: null, history: [] };
    if (!g.daily || g.daily.day !== today()) g.daily = { day: today(), dice: 0, rolled: 0, byType: {} };
    return g;
}
// Free rolls left today (GetUserFreeRegularDiceNum / GetUserFreeLimitedDiceNum)
function freeLeft(g, type) {
    const rule = type === 'Regular' ? 'Regular_Dice_Receive_Today_Receivable_Count' : 'Limited_Dice_Receive_Today_Receivable_Count';
    const total = inventory.ruleNum(rule, type === 'Regular' ? 3 : 0) + (type === 'Regular' ? campaignSum(2) : 0);
    return Math.max(0, total - (g.daily.byType[ROLL_TYPES[type]] || 0));
}
// Character story fragments: receipts added today by rainbow spaces (lib/growth.js fragmentTotalLimit adds this)
function fragmentBonusToday() {
    const f = (state.load().boardGame || {}).fragment;
    return f && f.day === today() ? f.n : 0;
}
const boardGameOf = (id, g) => ({ master_board_game_id: id, total_dice_num: g.totalDice, daily_dice_num: g.daily.dice, total_rolled_count: g.totalRolled, daily_rolled_count: g.daily.rolled, now_position: g.position });
const effectList = (id, g) => (g.double ? [{ master_board_game_id: id, event_type: 7, value1: g.double.rate, value2: g.double.count }] : []);
const dailyList = (g) => Object.values(ROLL_TYPES).map((t) => ({ roll_type: t, daily_rolled_count: g.daily.byType[t] || 0 }));
const fragmentIncrease = () => ({ increased_count: fragmentBonusToday() });

module.exports = function register(app) {
    const body = (req) => ({ ...(req.query || {}), ...(req.body && typeof req.body === 'object' ? req.body : {}) });
    const fail = (res, ep, msg) => { console.log('board_game/' + ep + ':', msg); return res.status(400).json({ error: msg }); };

    app.all('/v1/board_game/update', (req, res) => {
        const id = String(body(req).master_board_game_id || '');
        const m = master(id);
        if (!m) return fail(res, 'update', L('すごろくがありません: ', 'No such board game: ') + id);
        const g = record(id);
        state.save();
        res.json({ result: { boardGame: boardGameOf(id, g), boardGameDailyRolledCountList: dailyList(g), fragmentReceiveCountIncrease: fragmentIncrease(), boardGameEffectEventList: effectList(id, g) } });
    });

    app.all('/v1/board_game/reward_receipt_history', (req, res) => {
        const id = String(body(req).master_board_game_id || '');
        const g = (((state.load().boardGame || {}).games) || {})[id];
        res.json({ result: { boardGameRewardReceiptHistoryList: g ? g.history.slice().reverse() : [] } });
    });

    app.all('/v1/board_game/roll', (req, res) => {
        const b = body(req);
        const id = String(b.master_board_game_id || '');
        const type = String(b.roll_type || '');
        const m = master(id);
        if (!m) return fail(res, 'roll', L('すごろくがありません: ', 'No such board game: ') + id);
        if (!isOpen(m.game)) return fail(res, 'roll', L('開催期間外です: ', 'Not open now: ') + id);
        if (!(type in ROLL_TYPES)) return fail(res, 'roll', L('roll_type が違います: ', 'Unknown roll_type: ') + type);
        const limited = type === 'Limited' || type === 'LimitedGem';
        const fixed = Number(b.limited_dice_number);
        if (limited && !(Number.isInteger(fixed) && fixed >= 1 && fixed <= 6)) return fail(res, 'roll', L('確定サイコロの目は 1〜6: ', 'limited_dice_number must be 1-6: ') + b.limited_dice_number);
        const g = record(id);
        const acc = inventory.newAsset();
        // Pay: a free roll, a dice item, or gems
        let paid = '';
        if (type === 'Regular' || type === 'Limited') {
            if (freeLeft(g, type) > 0) paid = L('無料', 'free');
            else {
                const item = limited ? m.game.LimitedItemId : m.game.RegularItemId;
                const r = inventory.consume({ [item]: 1 });
                if (r.error) return fail(res, 'roll', r.error);
                acc.items.add(item);
                paid = item;
            }
        } else {
            const table = T(limited ? 'BoardGame/LimitedDiceBuySetting.csv' : 'BoardGame/RegularDiceBuySetting.csv').filter((r) => r.Flag !== 'False').sort((x, y) => Number(x.UseCount) - Number(y.UseCount));
            const n = (g.daily.byType[ROLL_TYPES[type]] || 0) + 1;
            const row = table.filter((r) => Number(r.UseCount) <= n).pop() || table[0];
            if (!row) return fail(res, 'roll', L('サイコロの購入設定がありません', 'No dice purchase setting'));
            if (n > Math.max(...table.map((r) => Number(r.UseCount)))) return fail(res, 'roll', L('今日はもうジェムで振れません', 'No more gem rolls today'));
            const cost = inventory.parseCost(row.Item);
            const r = inventory.consume(cost);
            if (r.error) return fail(res, 'roll', r.error);
            for (const k of Object.keys(cost)) if (k === 'Item_Stone_Free') acc.stone = true; else acc.items.add(k);
            paid = Object.entries(cost).map(([k, v]) => `${k}×${v}`).join(' ');
        }
        g.daily.byType[ROLL_TYPES[type]] = (g.daily.byType[ROLL_TYPES[type]] || 0) + 1;

        const results = [];
        const history = [];
        const gauge = [];
        const mul = Math.max(1, campaigns(1).reduce((a, r) => a * (Number(r.ContentFixedValue) || 1), 1));
        const size = m.board.length;
        const give = (rewardId, why) => {
            if (!rewardId) return [];
            let list = require('./reward').roll(rewardId);
            let rate = mul;
            if (g.double) { rate *= g.double.rate; g.double.count -= 1; if (g.double.count <= 0) g.double = null; }
            if (rate > 1) list = list.map((x) => ({ ...x, amount: x.amount * rate }));
            inventory.grant(list, acc);
            for (const x of list) history.push({ master_board_game_id: id, sheet_type: x.sheet_type, master_content_id: x.master_id, amount: x.amount, message: why, received_at: nowSec() });
            return list;
        };
        const eventAt = (index) => m.events[(m.board.find((r) => Number(r.Index) === index) || {}).InvokedEventId] || null;
        // Resolve a space's event; returns the extra steps (roll again / warp)
        const resolve = (index, rewards, depth) => {
            let ev = eventAt(index);
            const out = { ev, extra: null };
            if (!ev) return out;
            if (ev.InvokedEventType === '9') { // random: one of the events in UniqueValue
                const ids = String(ev.UniqueValue || '').split(/\s+/).filter((x) => m.events[x]);
                if (ids.length) ev = m.events[ids[Math.floor(Math.random() * ids.length)]];
            }
            out.ev = ev;
            switch (ev.InvokedEventType) {
                case '2': case '6': rewards.push(...give(ev.ReceiveRewardId, ev.Name || ev.InvokedEventId)); break;
                case '1': if (index !== 1) rewards.push(...give(ev.ReceiveRewardId, ev.Name || ev.InvokedEventId)); break; // the start itself is paid when passing
                case '3': {
                    const s = state.load();
                    const f = s.boardGame.fragment && s.boardGame.fragment.day === today() ? s.boardGame.fragment : { day: today(), n: 0 };
                    f.n += Number(ev.UniqueValue) || 1;
                    s.boardGame.fragment = f;
                    break;
                }
                case '5': if (depth < 10) out.extra = 'again'; break;
                case '7': {
                    const [rate, count] = String(ev.UniqueValue || '2 1').split(/\s+/).map(Number);
                    g.double = { rate: rate || 2, count: count || 1 };
                    break;
                }
                case '8': if (depth < 10) out.extra = 'warp'; break;
                default: break;
            }
            return out;
        };
        // The result queue (client: LegerokuPageBehaviour takes one result at a time): a result without an event and with
        // diceNumber moves the piece (to stopMassIndex), a result with an event (invokeEventId) plays that space's event.
        // So a roll gives [move, event of the space]; a warp event carries its destination in stopMassIndex.
        // A "roll again" event (type 5) plays the dice animation with its own diceNumber and then moves that many squares,
        // so it carries the extra roll and no separate move result follows. diceNumber must never be 0 there
        // (UILegeroku_*DiceRoll_00 does not exist); other events carry the number of the move that led to them.
        const pushEvent = (ev, index, rewards, n) => results.push({ stopMassIndex: index, invokeEventId: ev ? Number(ev.InvokedEventId) : 0, invokeEventType: ev ? Number(ev.InvokedEventType) : 0, diceNumber: n, receiveMassReward: rewards });
        // The event of the space the piece stopped on (and what follows it: roll again / warp)
        const land = (dest, rewards, depth, n) => {
            g.position = dest;
            const r = resolve(dest, rewards, depth);
            if (r.extra === 'warp') {
                const exclude = new Set(['1', '5', '7', '8']);
                const cands = m.board.map((x) => Number(x.Index)).filter((i) => i !== dest && !exclude.has((eventAt(i) || {}).InvokedEventType));
                const to = cands.length ? cands[Math.floor(Math.random() * cands.length)] : dest;
                pushEvent(r.ev, to, rewards, n);
                if (to !== dest) land(to, [], depth + 1, n);
                return;
            }
            if (r.extra === 'again') {
                const again = 1 + Math.floor(Math.random() * 6);
                pushEvent(r.ev, dest, rewards, again);
                step(again, depth + 1, true);
                return;
            }
            pushEvent(r.ev, dest, rewards, n);
        };
        // One move of n squares (byEvent: the "roll again" event result already plays this move)
        const step = (n, depth, byEvent) => {
            const rewards = [];
            const from = g.position;
            const dest = ((from - 1 + n) % size) + 1;
            if (from - 1 + n >= size) { const start = eventAt(1); if (start) rewards.push(...give(start.ReceiveRewardId, start.Name || start.InvokedEventId)); } // passed or reached the start
            const before = g.totalDice;
            g.totalDice += n; g.daily.dice += n;
            for (const t of m.totals) if (before < t.point && g.totalDice >= t.point) { const list = require('./reward').roll(t.reward); inventory.grant(list, acc); gauge.push(...list); for (const x of list) history.push({ master_board_game_id: id, sheet_type: x.sheet_type, master_content_id: x.master_id, amount: x.amount, message: L('すごろくポイント ', 'Board game points ') + t.point, received_at: nowSec() }); }
            if (n === 6 && campaignSum(3) > 0) { const list = [{ sheet_type: 1, master_id: m.game.RegularItemId, amount: campaignSum(3) }]; inventory.grant(list, acc); rewards.push(...list); }
            if (!byEvent) results.push({ stopMassIndex: dest, invokeEventId: 0, invokeEventType: 0, diceNumber: n, receiveMassReward: [] });
            land(dest, rewards, depth, n);
        };
        const number = limited ? fixed : 1 + Math.floor(Math.random() * 6);
        g.totalRolled += 1; g.daily.rolled += 1;
        step(number, 0);
        g.history.push(...history);
        if (g.history.length > 200) g.history = g.history.slice(-200);
        state.save();
        console.log(`board_game/roll: ${id} ${type} (${paid}) ${L('出目', 'rolled')} ${number} → ${results.map((r) => (!r.invokeEventId || r.invokeEventType === 5 ? L('移動', 'move ') + r.diceNumber + '→' : '') + r.stopMassIndex + (r.invokeEventId ? '[' + r.invokeEventId + ']' : '')).join(' / ')} ${L('累計', 'total')} ${g.totalDice}`);
        const result = {
                boardGame: boardGameOf(id, g),
                boardGameDailyRolledCount: { roll_type: ROLL_TYPES[type], daily_rolled_count: g.daily.byType[ROLL_TYPES[type]] },
                fragmentReceiveCountIncrease: fragmentIncrease(),
                boardGameResultValueObjectList: results,
                boardGameRewardReceiptHistoryList: g.history.slice().reverse(),
                player_all_asset: inventory.assetOf(acc),
                newReceiveGaugeRewardList: gauge,
                boardGameEffectEventList: effectList(id, g),
                auto_sell_item_list: [],
                MissionProgressList: [],
                limited_mission_progress_list: []
        };
        if (!type.endsWith('Gem')) return res.json({ result });
        const paymentId = crypto.randomUUID();
        const created = new Date().toISOString().replace('Z', '000Z');
        const unprocessedList = [{
            Id: Math.floor(Math.random() * 1e8) + 1e8, DmmXgPaymentId: paymentId, PlayerId: playerId(), Status: 0, ProductCategory: 2, ExchangeCount: 1,
            PurchaseActionType: 'BoardGameRoll', PurchaseActionId1: id, PurchaseActionId2: type, PurchaseActionId3: String(b.limited_dice_number || 0), PurchaseActionId4: '1',
            PaidWith: null, CreatedAt: created, UpdatedAt: created
        }];
        const pay = { xgHttpStatus: 201, platformId: 'dmm', deviceId: 'pc', ratingId: null, type: 'payment', paymentId, paidStoneBalance: 0, freeStoneBalance: inventory.stones(), unprocessedList };
        pendingPayments[paymentId] = { ...pay, status: 'complete', ...result };
        res.json({ result: { ...pay, status: 'start' } });
    });

    // Result of a gem roll (see pendingPayments). Other payment IDs go on to the next handler
    app.all('/v1/payment/update_use_currency', (req, res, next) => {
        const pid = req.body && req.body.paymentId;
        if (!pid || !pendingPayments[pid]) return next();
        const result = pendingPayments[pid];
        delete pendingPayments[pid];
        res.json({ result });
    });
};
module.exports.fragmentBonusToday = fragmentBonusToday;
