// Compute character stats etc. from master data (CSV extracted into data/master_csv/).
// The formulas were checked against the real-server data of 102 owned characters and all match:
//   level part       = round(initial + level increase × (level - 1))
//   limit-break part = round(limit-break increase × limit-break stage)
//   final value      = round((level part + limit-break part + flat addition) × (1 + total added % / 100))
// Newly obtained characters start at level 1 with no additions; only the memory book ratio applies
// (the ratio is determined by faction type for mains and support type for supports; reverse-looked-up from owned characters' real data).
const fs = require('fs');
const path = require('path');

const DIR = require('./paths').MASTER_CSV;
const { isEn } = require('./lang');
// For English display (CSVs of the language master, written by tools/export_lang_csv.py). Used only for the admin viewer's display
// (character names, skills, profiles, event names, etc.) when language in data/config.json is en. Not used for game calculations
const EN_DIR = path.join(__dirname, '..', 'data', 'master_csv_en');
const STATS = ['Hp', 'PhysicalAttack', 'PhysicalDefence', 'MagicalAttack', 'MagicalDefence', 'Technique']; // CSV column order
const MAIN_CODE = 'ユーザ用1';
const SUPPORT_CODE = 'ユーザ用サポート1';

function parseCsv(text) {
    const rows = [];
    let row = [], cur = '', q = false;
    for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (q) {
            if (c === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c;
        } else if (c === '"') q = true;
        else if (c === ',') { row.push(cur); cur = ''; }
        else if (c === '\n') { row.push(cur.replace(/\r$/, '')); rows.push(row); row = []; cur = ''; }
        else cur += c;
    }
    if (cur || row.length) { row.push(cur); rows.push(row); }
    return rows;
}
const loadRows = (file) => parseCsv(fs.readFileSync(path.join(DIR, file), 'utf8').replace(/^﻿/, '')).slice(2).filter((r) => r.length > 2);
// Rows for display: the English CSV when en (files without one stay Japanese)
const textRows = (file, en) => {
    if (en) {
        const p = path.join(EN_DIR, file);
        if (fs.existsSync(p)) return parseCsv(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '')).slice(2).filter((r) => r.length > 2);
    }
    return loadRows(file);
};
const JA_TEXT = /[\u3040-\u30ff\u4e00-\u9fff]/;
// English name (JP-only characters missing from the language master use the English name in data/character_release_order.json)
let releaseNames = null;
function releaseNameEn(id) {
    if (!releaseNames) {
        releaseNames = {};
        try { for (const c of JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'character_release_order.json'), 'utf8')).characters) if (c.nameEn) releaseNames[c.id] = c.nameEn; } catch (e) { /* none */ }
    }
    return releaseNames[id] || '';
}
// Character name for display
function displayName(id) {
    const row = tables().chars[id];
    if (!isEn()) return row ? row[2] : '';
    const x = extraTables(true);
    const en = (x.charText[id] || {}).name;
    if (en && !JA_TEXT.test(en)) return en;
    return releaseNameEn(id) || en || (row ? row[2] : '');
}
// Event name for display (from EventId)
// Events missing from the language master (JP-only) use the English name of the title-screen preset (bgm_<EventId> in data/title_presets_en.json)
let presetEn = null;
function eventName(id, ja) {
    if (!isEn()) return ja;
    const en = extraTables(true).eventName[id];
    if (en && !JA_TEXT.test(en)) return en;
    if (!presetEn) { try { presetEn = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'title_presets_en.json'), 'utf8')).names || {}; } catch (e) { presetEn = {}; } }
    const p = presetEn['bgm_' + id];
    return p ? p.replace(/ \(BGM only\)$/, '') : ja;
}
const numMap = (file) => Object.fromEntries(loadRows(file).map((r) => [r[1] + '|' + r[2], r.slice(3).map(Number)]));

let cache = null;
function tables() {
    if (cache) return cache;
    cache = {
        chars: Object.fromEntries(loadRows('Character/Character.csv').filter((r) => r.length > 16).map((r) => [r[1], r])),
        init: numMap('Character/CharacterInitStatus.csv'),
        mainLv: numMap('Character/MainCharacterLevelStatus.csv'),
        mainBr: numMap('Character/MainCharacterBreakLimitStatus.csv'),
        supLv: numMap('Character/SupportCharacterLevelStatus.csv'),
        supBr: numMap('Character/SupportCharacterBreakLimitStatus.csv'),
        favLevel: parseCsv(fs.readFileSync(path.join(DIR, 'Fusion/FavoriteLevelUp.csv'), 'utf8').replace(/^\uFEFF/, '')).slice(2).filter((r) => r.length >= 2 && r[1] !== '').map((r) => Number(r[1])), // Exp required for affection Lv1, Lv2, ... (per level)
        favCondition: loadRows('ReleaseTagCondition/FavoriteCondition.csv'),
        charStory: loadRows('Character/CharacterStory.csv'),
        storyList: loadRows('Story/StoryList.csv'),
        favStatus: Object.fromEntries(loadRows('FavoriteStatus/FavoriteStatusSetting.csv').map((r) => [r[1], r]))
    };
    return cache;
}

// Info on obtainable characters in the master (null if none)
function characterInfo(id) {
    const t = tables();
    const row = t.chars[id];
    if (!row) return null;
    const isMain = !!t.mainLv[id + '|' + MAIN_CODE];
    const isSupport = !isMain && !!t.supLv[id + '|' + SUPPORT_CODE];
    if (!isMain && !isSupport) return null;
    return {
        id, isMain, isSupport,
        code: isMain ? MAIN_CODE : SUPPORT_CODE,
        rarity: row[5],
        forceType: row[9],
        supportType: row[11],
        initialSkillId: row[16]
    };
}

const zeroStat = () => ({ Hp: 0, PhysicalAttack: 0, PhysicalDefence: 0, MagicalAttack: 0, MagicalDefence: 0, Technique: 0, PhysicalAndMagicalAttack: 0 });

// Level part, limit-break part and final value (pass the added ratio pct as a per-stat array [Hp, ATK, DEF, MATK, MDEF, DEX])
function computeStats(info, level, breakLimit, pct) {
    const t = tables();
    const key = info.id + '|' + info.code;
    const lv = (info.isMain ? t.mainLv : t.supLv)[key];
    const br = (info.isMain ? t.mainBr : t.supBr)[key];
    const base = t.init[key];
    const levelPart = zeroStat(), breakPart = zeroStat(), total = zeroStat();
    STATS.forEach((name, i) => {
        levelPart[name] = Math.round(base[i] + lv[i] * (level - 1));
        breakPart[name] = Math.round(br[i] * breakLimit);
        total[name] = Math.floor(((levelPart[name] + breakPart[name]) * (100 + (pct ? pct[i] : 0)) + 50) / 100);
    });
    return { levelPart, breakPart, total };
}


// ---- affection ----
// Cumulative affection exp (90800 for Lv20). Sum the "required exp" in Fusion/FavoriteLevelUp.csv from Lv1
function favoriteExp(level) {
    return tables().favLevel.slice(0, level).reduce((a, b) => a + b, 0);
}
const favoriteMaxLevel = () => tables().favLevel.length;

// Flat stat bonus from affection. Among the tags of unlock type 8 (stat increase) in the "unlock settings" with the same unit type and rarity,
// sum those whose Lv is at or below the current affection
function favorabilityBonus(id, level) {
    const t = tables();
    const row = t.chars[id];
    const bonus = zeroStat();
    if (!row) return bonus;
    const rows = t.favCondition.filter((r) => r[2] === row[4] && r[3] === row[5] && r[5] === '8' && Number(r[4]) <= level);
    const seen = new Set();
    for (const r of rows) {
        if (seen.has(r[6])) continue; // When the same tag appears in several settings (Startup / Default etc.), count it only once
        seen.add(r[6]);
        const s = t.favStatus[r[6]];
        if (!s) continue;
        // Columns: 0=character type 1=tag, then 3 columns each (apply?, increase, increase %) for HP, attack, defense, magic attack, magic defense, technique
        STATS.forEach((name, i) => {
            if (s[2 + i * 3] === 'True' && s[3 + i * 3] !== '') bonus[name] += Number(s[3 + i * 3]);
        });
    }
    return bonus;
}

// ---- owner of story-scene stills (adv/still) ----
// Character/CharacterStory.csv: names of climax thumbnails (…_st_0201 etc.) and post-movie stills (…_st_0202 etc.) are tied to characters and stories
const cgCache = {};
function cgStills() {
    const en = isEn();
    if (cgCache[en]) return cgCache[en];
    const t = tables(), x = extraTables(en);
    const storyName = {};
    t.storyList.forEach((r) => { storyName[r[1]] = r[3]; });
    const out = {};
    for (const r of t.charStory) {
        const charId = r[1], storyId = r[2], thumb = r[4], still = r[5];
        const row = t.chars[charId];
        const base = { characterId: charId, characterName: row ? displayName(charId) : charId, storyId, storyName: (en ? x.storyName[storyId] && x.storyName[storyId].name : storyName[storyId]) || storyName[storyId] || '' };
        if (thumb) out[thumb] = { ...base, role: en ? 'Climax thumbnail' : 'クライマックス用' };
        if (still) out[still] = { ...base, role: en ? 'After the movie' : 'ムービー後' };
    }
    cgCache[en] = out;
    return out;
}

// ---- character details (for the viewer: name supplement, stats, skills, profile) ----
// To tell apart characters with the same name (costume variants), use the story resource name (cs_jeanne_shogatsu_01 -> New Year) and the release version.
const SOLDIER = { Soldier: 'ソルジャー', Lancer: 'ランサー', Rider: 'ライダー', Saint: 'セイント', Dark: 'ダーク', Shooter: 'シューター', Wing: 'ウィング', Assassin: 'アサシン', Void: '無' };
const VARIANT = {
    mizugi: '水着', gakuen: '学園', wedding: 'ウェディング', '2nd': '2nd', shogatsu: '正月', christmas: 'クリスマス', valentine: 'バレンタイン',
    halloween: 'ハロウィン', link: 'リンク', racequeen: 'レースクイーン', half: 'ハーフアニバーサリー', onehalf: '1.5周年', dress: 'ドレス', yukata: '浴衣',
    little: 'リトル', angel: '天使', bunny: 'バニー', anniversary: '周年', devil: '悪魔', maid: 'メイド', pajama: 'パジャマ', hinamatsuri: 'ひな祭り',
    kamihime: '神姫コラボ', shikigami: '式神', taisouhuku: '体操服', onsen: '温泉', hotspring: '温泉', sister: 'シスター', comiket: 'コミケ', cheer: 'チア',
    china: 'チャイナ', piacarrot3: 'ピアキャロット'
};
const csvIndex = (file, keyCol, en) => {
    const m = new Map();
    for (const r of textRows(file, en)) { const k = r[keyCol]; if (!m.has(k)) m.set(k, []); m.get(k).push(r); }
    return m;
};
const extras = {};
function extraTables(en = isEn()) {
    if (extras[en]) return extras[en];
    const t = tables();
    const names = (file) => Object.fromEntries(textRows(file, en).map((r) => [r[0], r[2]]));
    const soldier = {};
    for (const r of loadRows('BattleCommon/Soldier.csv')) soldier[r[0]] = SOLDIER[(r[2] || '').replace('SimulationIcon', '')] || r[2];
    const storyName = {};
    (en ? textRows('Story/StoryList.csv', true) : t.storyList).forEach((r) => { storyName[r[1]] = { name: r[3], adv: r[4] }; });
    const charText = {};
    if (en) for (const r of textRows('Character/Character.csv', true)) if (r.length > 21) charText[r[1]] = { name: r[2], explanation: r[21] };
    const eventName = {};
    if (en) for (const r of textRows('Event/Event.csv', true)) if (r[3]) eventName[r[3]] = (r[4] || '').replace(/\n/g, ' ');
    const storiesByChar = new Map();
    for (const r of t.charStory) { if (!storiesByChar.has(r[1])) storiesByChar.set(r[1], []); storiesByChar.get(r[1]).push(r); }
    const extra = {
        charText, eventName,
        tenmei: names('ForceType/TenmeiType.csv'), force: names('ForceType/ForceType.csv'), support: names('ForceType/SupportType.csv'), soldier,
        storyName, storiesByChar,
        profile: csvIndex('Character/CharacterProfileText.csv', 1, en),
        talent: csvIndex('Character/CharacterTalentSkill.csv', 1),
        supAbility: csvIndex('Character/SupportCharacterAbilitySkill.csv', 1),
        maxLevel: Math.max(...loadRows('Fusion/CharacterLevelUp.csv').map((r) => Number(r[2]) || 0)),
        skillFiles: {}, en
    };
    extras[en] = extra;
    return extra;
}
function skillGroup(file, groupId) {
    const x = extraTables();
    if (!x.skillFiles[file]) x.skillFiles[file] = csvIndex(file, 1, x.en);
    const rows = x.skillFiles[file].get(String(groupId));
    if (!rows) return null;
    const head = rows.filter((r) => r[2] === '' && r[3] === '');
    const name = (head.find((r) => r[4] === '2') || [])[5] || '';
    const descRow = head.find((r) => r[4] === '4');
    const desc = descRow ? descRow.slice(6, 12).filter((s) => s && s !== '未使用' && s !== 'Unused') : [];
    return { group: String(groupId), name, descriptions: [...new Set(desc)] };
}
function variantOf(id) {
    const x = extraTables();
    const stories = x.storiesByChar.get(id) || [];
    const first = stories[0] && x.storyName[stories[0][2]];
    let key = '';
    if (first) {
        const m = /^(?:cs|hs|story)_(.+?)_(\d+)$/i.exec(first.adv || '');
        if (m) {
            const parts = m[1].toLowerCase().split('_');
            const hit = parts.find((p) => VARIANT[p]);
            key = hit || '';
        }
    }
    return { key, label: key ? VARIANT[key] : '', storyTitle: first ? first.name : '' };
}
// Short info for lists (built in bulk so the full tables are not looked up per character every time)
const listCaches = {};
function listMeta() {
    const en = isEn();
    if (listCaches[en]) return listCaches[en];
    const t = tables(), x = extraTables(en);
    const listCache = listCaches[en] = {};
    for (const [id, row] of Object.entries(t.chars)) {
        const v = variantOf(id);
        listCache[id] = {
            version: row[0], variant: v.label, variantKey: v.key,
            attr: [row[7], row[8]].filter(Boolean).map((n) => x.tenmei[n]).filter(Boolean).join(en ? ' / ' : '・'),
            force: x.force[row[9]] || '', soldier: x.soldier[row[10]] || ''
        };
    }
    return listCache;
}
function characterDetails(id, level, breakLimit) {
    const t = tables(), x = extraTables();
    const row = t.chars[id];
    if (!row) return null;
    const info = characterInfo(id);
    const v = variantOf(id);
    const releaseLevel = (tag) => {
        const hit = t.favCondition.find((r) => r[6] === tag && r[2] === row[4] && r[3] === row[5]);
        return hit ? Number(hit[4]) : null;
    };
    const skills = [];
    if (row[16]) {
        const s = skillGroup('Skill/SkillListActive.csv', row[16]) || skillGroup('Skill/SkillListMaster.csv', row[16]);
        if (s) skills.push({ kind: '初期スキル', ...s });
    }
    for (const r of x.talent.get(id) || []) {
        const s = skillGroup('Skill/SkillListTalent.csv', r[3]);
        if (s) skills.push({ kind: 'タレント', ...s });
    }
    for (const r of x.supAbility.get(id) || []) {
        const s = skillGroup('Skill/SkillListSupportAbility.csv', r[3]);
        if (s) skills.push({ kind: 'サポートアビリティ', ...s });
    }
    const lv = Math.min(Math.max(parseInt(level, 10) || 1, 1), x.maxLevel);
    const br = Math.min(Math.max(parseInt(breakLimit, 10) || 0, 0), 5);
    let stats = null;
    if (info) { const c = computeStats(info, lv, br, null); stats = { level: lv, breakLimit: br, total: c.total, levelPart: c.levelPart, breakPart: c.breakPart }; }
    return {
        id, name: displayName(id) || row[2], version: row[0], gender: row[3], unitType: row[4], rarity: row[5], specialRarity: row[6],
        variant: v.label, variantKey: v.key, storyTitle: v.storyTitle,
        attr: [row[7], row[8]].filter(Boolean).map((n) => x.tenmei[n]).filter(Boolean),
        force: x.force[row[9]] || '', soldier: x.soldier[row[10]] || '', supportType: x.support[row[11]] || '',
        moving: row[13], range: row[14], explanation: (x.en && (x.charText[id] || {}).explanation) || row[21],
        isMain: info ? info.isMain : false, isSupport: info ? info.isSupport : false,
        stories: (x.storiesByChar.get(id) || []).map((r) => ({ id: r[2], name: (x.storyName[r[2]] || {}).name || '', unlock: r[3] ? releaseLevel(r[3]) : 0 })),
        profile: (x.profile.get(id) || []).map((r) => ({ index: Number(r[2]), text: r[3].replace(/\s*\n\s*/g, x.en ? ' ' : ''), unlock: r[4] ? releaseLevel(r[4]) : 0 })).sort((a, b) => a.index - b.index),
        skills, maxLevel: x.maxLevel, stats
    };
}

// ---- clues for the title screen ----
// Event.csv: 3 EventId, 4 EventName, 8 start, 9 end, 20 PrefabPath (background prefab), 21 BgmResourceId, 22 BgResourceId, 23 LogoResourceId
// Item/MyPageMemoryBackgroundList.csv: 0 version, 1 ItemId, 2 BgResourceId, 3 PrefabPath
// Only Event.csv has the background prefab and BGM on the same row (the anniversary titles mo_title_* are not tied to a BGM in any table)
const titleCaches = {};
function titleSources() {
    if (titleCaches[isEn()]) return titleCaches[isEn()];
    const events = {};
    for (const r of loadRows('Event/Event.csv')) {
        const p = r[20];
        if (!p) continue;
        (events[p] = events[p] || []).push({ id: r[3], name: eventName(r[3], r[4]), start: (r[8] || '').slice(0, 10), end: (r[9] || '').slice(0, 10), bgm: r[21] || '', bg: r[22] || '', logo: r[23] || '' });
    }
    // Item/ItemList.csv: 3 ItemId, 4 Name, 5 Description (a memory background's description says "This is the memory of event 'event name'")
    const itemText = {};
    for (const r of loadRows('Item/ItemList.csv')) if (r[3] && r[3].startsWith('Item_MyPageMemory')) itemText[r[3]] = { name: r[4] || '', desc: r[5] || '' };
    const memory = {};
    for (const r of loadRows('Item/MyPageMemoryBackgroundList.csv')) if (r[3]) memory[r[3]] = { itemId: r[1], version: r[0], itemName: (itemText[r[1]] || {}).name || '', itemDesc: (itemText[r[1]] || {}).desc || '' };
    titleCaches[isEn()] = { events, memory };
    return titleCaches[isEn()];
}

// Event logo: Event.csv 3 EventId, 4 EventName, 8 start, 9 end, 23 LogoResourceId
function eventLogoList() {
    return loadRows('Event/Event.csv').filter((r) => r[23]).map((r) => ({ logo: r[23], eventId: r[3], name: eventName(r[3], r[4]), start: (r[8] || '').slice(0, 10), end: (r[9] || '').slice(0, 10) }));
}

// BGM info for the viewer's BGM tab: { <BgmResourceId>: { title, mypage, events: [{ name, start }], uses: { <csv file>: count } } }
//   title : the name of the My Page BGM item (Item/MyPageBgmList.csv -> Item/ItemList.csv). Only tracks that can be set on My Page have one
//   events: rows of Event/Event.csv whose BgmResourceId (21) is this BGM
//   uses  : how many times the ID appears in the other master tables (battles: AllayTurnBGM / EnemyTurnBGM, etc.)
const bgmCaches = {};
function bgmSources() {
    if (bgmCaches[isEn()]) return bgmCaches[isEn()];
    const out = {};
    const get = (id) => (out[id] = out[id] || { title: '', mypage: false, events: [], uses: {} });
    const itemName = {};
    for (const r of textRows('Item/ItemList.csv', isEn())) if (r[3] && r[3].startsWith('Item_MyPageBGM')) itemName[r[3]] = r[4] || '';
    for (const r of loadRows('Item/MyPageBgmList.csv')) if (r[3]) { const b = get(r[3]); b.mypage = true; b.title = b.title || itemName[r[1]] || ''; }
    for (const r of loadRows('Event/Event.csv')) if (r[21]) get(r[21]).events.push({ name: eventName(r[3], r[4]), start: (r[8] || '').slice(0, 10) });
    const skip = new Set(['Item/ItemList.csv', 'Item/MyPageBgmList.csv', 'Event/Event.csv']);
    const walk = (rel) => {
        for (const e of fs.readdirSync(path.join(DIR, rel), { withFileTypes: true })) {
            const f = rel ? rel + '/' + e.name : e.name;
            if (e.isDirectory()) { walk(f); continue; }
            if (!f.endsWith('.csv') || skip.has(f)) continue;
            const text = fs.readFileSync(path.join(DIR, f), 'utf8');
            if (!text.includes('bgm_')) continue;
            for (const m of text.matchAll(/\bbgm_[A-Za-z0-9_]+/g)) { const u = get(m[0]).uses; u[f] = (u[f] || 0) + 1; }
        }
    };
    walk('');
    bgmCaches[isEn()] = out;
    return out;
}

module.exports = { bgmSources, eventLogoList, titleSources, cgStills, characterInfo, computeStats, zeroStat, STATS, tables, favoriteExp, favoriteMaxLevel, favorabilityBonus, characterDetails, listMeta, displayName };
