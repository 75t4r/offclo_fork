// Updates the server to the latest version on GitHub. Run it with update.bat (see "Updating" in README.md).
//
// Kept:     your save data (data/state/), certificates (ssl/), game assets (public/, files/, data/master_csv/, data/en_assets/ ...)
//           and your settings in data/config.json (a copy is saved as data/config.json.bak first).
// Replaced: every other file of this repository. Your own edits to those files are lost.
//
// Works both for a git clone and for a folder extracted from the ZIP download (it is turned into a git folder the first time).
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const REPO = process.env.OFFCLO_REPO || 'https://github.com/suzaku38/offclo.git';
const BRANCH = 'master';
const CONFIG = path.join(ROOT, 'data', 'config.json');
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

// ---- Git installed? ----
try {
    run('git', ['--version'], true);
} catch (e) {
    fail('Git is not installed.\nInstall Git for Windows from https://gitforwindows.org/ (the default options are fine), then run update.bat again.');
}

console.log('Updating the server. Stop the server (close its window) before updating.\n');

// ---- Save your settings ----
let userText = null, userConfig = null;
if (fs.existsSync(CONFIG)) {
    userText = fs.readFileSync(CONFIG, 'utf8');
    fs.writeFileSync(CONFIG + '.bak', userText);
    try { userConfig = JSON.parse(userText.replace(/^﻿/, '')); } catch (e) { userConfig = null; }
}

try {
    // ---- A ZIP download has no .git folder: make it a git folder linked to GitHub ----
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
    } else {
        if (before) {
            const log = git(['log', '--format=  - %s', before + '..' + after]);
            if (log) console.log('\nChanges:\n' + log);
        }
        // Replace the repository's files with the latest version. Files that are not part of the repository
        // (save data, certificates, assets) are not touched.
        git(['checkout', '-q', '-f', '-B', BRANCH, 'origin/' + BRANCH]);
    }
} catch (e) {
    fail('The update failed:\n' + e.message + '\n\nCheck your internet connection and try again. Your files were not changed.');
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
