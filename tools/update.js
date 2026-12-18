// Updates the server to the latest version on GitHub. Run it with update.bat (see "Updating" in README.md).
//
// Kept:     your save data (data/state/), certificates (ssl/), game assets (public/, files/, data/master_csv/, data/en_assets/ ...)
//           and your settings in data/config.json (a copy is saved as data/config.json.bak first).
// Replaced: every other file of this repository. Your own edits to those files are lost.
//
// With Git for Windows installed, it uses Git (a ZIP download is turned into a git folder the first time).
// Without Git, it downloads the ZIP of the latest version from GitHub and copies its files over yours
// (the list of files is kept in data/state/update_zip.json, so files removed from the repository are removed here too).
const { spawnSync } = require('child_process');
const fs = require('fs');
const https = require('https');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const REPO = process.env.OFFCLO_REPO || 'https://github.com/suzaku38/offclo.git';
const BRANCH = 'master';
const ZIP_URL = process.env.OFFCLO_ZIP || 'https://codeload.github.com/suzaku38/offclo/zip/refs/heads/' + BRANCH;
const CONFIG = path.join(ROOT, 'data', 'config.json');
const ZIP_STATE = path.join(ROOT, 'data', 'state', 'update_zip.json');
// Settings that follow the new version (they point at data shipped with it). Your values are kept for all other keys.
const UPDATE_KEYS = ['masterGuid'];

function run(cmd, args, quiet) {
    const opts = { cwd: ROOT, encoding: 'utf8', stdio: quiet ? 'pipe' : 'inherit' };
    // npm is a .cmd file on Windows, so it runs through the shell (as one command line; the arguments are fixed)
    const r = cmd === 'npm' ? spawnSync([cmd, ...args].join(' '), { ...opts, shell: true }) : spawnSync(cmd, args, opts);
    if (r.error) throw r.error;
    return r;
}
function git(args, quiet = true) {
    const r = run('git', args, quiet);
    if (r.status !== 0) throw new Error('git ' + args.join(' ') + ' failed.\n' + ((r.stderr || '') + (r.stdout || '')).trim());
    return (r.stdout || '').trim();
}
function fail(msg) {
    console.error('\n' + msg + '\n');
    process.exit(1);
}
function hasGit() {
    if (process.env.OFFCLO_NO_GIT) return false;
    try { return run('git', ['--version'], true).status === 0; } catch (e) { return false; }
}

// ---- Update with Git ----
function updateWithGit() {
    // A ZIP download has no .git folder: make it a git folder linked to GitHub
    if (!fs.existsSync(path.join(ROOT, '.git'))) {
        console.log('First update of a ZIP download: linking this folder to ' + REPO);
        git(['init', '-q']);
    }
    const remotes = git(['remote']).split(/\s+/);
    if (!remotes.includes('origin')) git(['remote', 'add', 'origin', REPO]);

    let before = null;
    try { before = git(['rev-parse', '--verify', '-q', 'HEAD']); } catch (e) { /* no commit yet (ZIP download) */ }

    console.log('Downloading the latest version...');
    git(['fetch', '-q', 'origin', BRANCH]);
    const after = git(['rev-parse', 'origin/' + BRANCH]);

    if (before === after) {
        console.log('\nYou already have the latest version.');
        return;
    }
    if (before) {
        const log = git(['log', '--format=  - %s', before + '..' + after]);
        if (log) console.log('\nChanges:\n' + log);
    }
    // Replace the repository's files with the latest version. Files that are not part of the repository
    // (save data, certificates, assets) are not touched.
    git(['checkout', '-q', '-f', '-B', BRANCH, 'origin/' + BRANCH]);
}

// ---- Update without Git (ZIP from GitHub) ----
function download(url, redirects = 5) {
    return new Promise((resolve, reject) => {
        https.get(url, { headers: { 'User-Agent': 'offclo-update' } }, (res) => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
                res.resume();
                return resolve(download(new URL(res.headers.location, url).toString(), redirects - 1));
            }
            if (res.statusCode !== 200) {
                res.resume();
                return reject(new Error('download failed: HTTP ' + res.statusCode));
            }
            const parts = [];
            res.on('data', (c) => parts.push(c));
            res.on('end', () => resolve(Buffer.concat(parts)));
            res.on('error', reject);
        }).on('error', reject);
    });
}
// GitHub writes the commit ID as the comment of the ZIP (end of central directory record)
function zipComment(buf) {
    const i = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    if (i < 0) return '';
    return buf.slice(i + 22, i + 22 + buf.readUInt16LE(i + 20)).toString('latin1').trim();
}
function extractZip(zip, dir) {
    // tar.exe of Windows 10 / 11 opens ZIP files; PowerShell's Expand-Archive is the fallback
    const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
    if (fs.existsSync(tar) && spawnSync(tar, ['-xf', zip, '-C', dir], { stdio: 'pipe' }).status === 0) return;
    const ps = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        'Expand-Archive -LiteralPath $env:OFFCLO_ZIPFILE -DestinationPath $env:OFFCLO_ZIPDIR -Force'],
        { stdio: 'pipe', env: { ...process.env, OFFCLO_ZIPFILE: zip, OFFCLO_ZIPDIR: dir } });
    if (ps.status !== 0) throw new Error('could not extract the ZIP file.\n' + String(ps.stderr || ''));
}
function listFiles(dir, base = '') {
    const out = [];
    for (const e of fs.readdirSync(path.join(dir, base), { withFileTypes: true })) {
        const rel = base ? base + '/' + e.name : e.name;
        if (e.isDirectory()) out.push(...listFiles(dir, rel));
        else if (e.isFile()) out.push(rel);
    }
    return out;
}
const safeRel = (rel) => rel && !rel.split('/').includes('..') && !path.isAbsolute(rel) && !/^[a-z]:/i.test(rel);

async function updateWithZip() {
    let saved = {};
    try { saved = JSON.parse(fs.readFileSync(ZIP_STATE, 'utf8')); } catch (e) { /* first update without Git */ }

    console.log('Git is not installed, so the latest version is downloaded as a ZIP file from GitHub...');
    const buf = await download(ZIP_URL);
    const commit = zipComment(buf);
    if (commit && commit === saved.commit) {
        console.log('\nYou already have the latest version.');
        return;
    }
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'offclo-update-'));
    try {
        const zip = path.join(tmp, 'offclo.zip');
        fs.writeFileSync(zip, buf);
        const out = path.join(tmp, 'x');
        fs.mkdirSync(out);
        extractZip(zip, out);
        const tops = fs.readdirSync(out);
        if (tops.length !== 1 || !fs.existsSync(path.join(out, tops[0], 'server.js'))) throw new Error('the ZIP file does not look like this server.');
        const src = path.join(out, tops[0]);
        const files = listFiles(src).filter(safeRel);
        // Replace the repository's files with the latest version. Files that are not part of the repository
        // (save data, certificates, assets) are not touched.
        for (const rel of files) {
            const to = path.join(ROOT, ...rel.split('/'));
            fs.mkdirSync(path.dirname(to), { recursive: true });
            fs.copyFileSync(path.join(src, ...rel.split('/')), to);
        }
        // Files that were in the previous version but are not any more
        const now = new Set(files);
        let removed = 0;
        for (const rel of saved.files || []) {
            if (now.has(rel) || !safeRel(rel) || rel.startsWith('data/state/')) continue;
            const p = path.join(ROOT, ...rel.split('/'));
            try { fs.unlinkSync(p); removed++; } catch (e) { /* already gone */ }
        }
        fs.mkdirSync(path.dirname(ZIP_STATE), { recursive: true });
        fs.writeFileSync(ZIP_STATE, JSON.stringify({ commit, files }, null, 1) + '\n');
        console.log('\nUpdated to version ' + (commit ? commit.slice(0, 7) : '(unknown)') + ' (' + files.length + ' files' + (removed ? ', ' + removed + (removed === 1 ? ' old file' : ' old files') + ' removed' : '') + ').');
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
}

(async () => {
    const useGit = hasGit();
    console.log('Updating the server. Stop the server (close its window) before updating.\n');

    // ---- Save your settings ----
    let userText = null, userConfig = null;
    if (fs.existsSync(CONFIG)) {
        userText = fs.readFileSync(CONFIG, 'utf8');
        fs.writeFileSync(CONFIG + '.bak', userText);
        try { userConfig = JSON.parse(userText.replace(/^﻿/, '')); } catch (e) { userConfig = null; }
    }

    try {
        if (useGit) updateWithGit();
        else await updateWithZip();
    } catch (e) {
        if (userText != null) fs.writeFileSync(CONFIG, userText);
        fail('The update failed:\n' + e.message + '\n\nCheck your internet connection and try again.' + (useGit ? ' Your files were not changed.' : ''));
    }

    // ---- Put your settings back ----
    if (userText != null) {
        let newConfig = null;
        try { newConfig = JSON.parse(fs.readFileSync(CONFIG, 'utf8').replace(/^﻿/, '')); } catch (e) { /* missing or broken */ }
        if (!userConfig) {
            console.log('\nYour data/config.json could not be read, so the new default settings are used.');
            console.log('Your old file was saved as data/config.json.bak.');
        } else if (newConfig) {
            const merged = { ...newConfig, ...userConfig };
            for (const k of UPDATE_KEYS) {
                if (k in newConfig) merged[k] = newConfig[k];
                else delete merged[k];
            }
            fs.writeFileSync(CONFIG, JSON.stringify(merged, null, 2) + '\n');
        } else {
            fs.writeFileSync(CONFIG, userText);
        }
    }

    // ---- Node.js packages ----
    console.log('\nChecking the Node.js packages (npm install)...');
    const npm = run('npm', ['install', '--no-audit', '--no-fund'], false);
    if (npm.status !== 0) fail('npm install failed. Check your internet connection and run update.bat again.');

    console.log('\nUpdate complete. Start the server with server_start.bat.');
})();
