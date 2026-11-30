// Kills any Chromium still running from the throwaway e2e profiles.
// Usage: node scripts/e2e-ax/kill-e2e-chrome.js
'use strict';
const { execSync } = require('child_process');
const profiles = ['.e2e-live-ext-profile', '.e2e-probe-dialog-profile', '.e2e-live-profile'];

let out = '';
try {
  out = execSync('wmic process get processid,parentprocessid,executablepath,commandline /format:csv',
    { encoding: 'utf8', windowsHide: true });
} catch (e) {
  out = (e.stdout || '') + '';
}
const killed = [];
for (const line of out.split(/\r?\n/)) {
  if (!/chrome|chromium/i.test(line)) continue;
  if (!profiles.some((p) => line.toLowerCase().includes(p.toLowerCase()))) continue;
  const cols = line.trim().split(',');
  const pid = Number(cols[cols.length - 1]);
  if (!pid) continue;
  try { execSync(`taskkill /PID ${pid} /F`, { stdio: 'ignore' }); killed.push(pid); } catch { /* gone */ }
}
console.log(killed.length ? 'killed pids: ' + killed.join(', ') : 'nothing to kill');
