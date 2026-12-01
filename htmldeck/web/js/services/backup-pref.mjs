// Whether a save keeps a backup of the old file in .htmldeck_bak: asked once, on the first
// save of a workspace file, then remembered in this browser (the save menu changes it).
import { $ } from '../core/utils.mjs';
import { t } from '../shared/lang.mjs';

const KEY = 'htmldeck_backups';
let asking = null;

// true / false once chosen; null while never asked. Storage blocked: keep backups, never ask.
export function backupPref() {
  try {
    const v = localStorage.getItem(KEY);
    return v === '1' ? true : v === '0' ? false : null;
  } catch { return true; }
}
export function setBackupPref(on) {
  try { localStorage.setItem(KEY, on ? '1' : '0'); } catch { /* storage blocked */ }
  syncBackupUI();
}
// The save menu's checkbox and the dialogs whose text says a backup is (or is not) kept.
export function syncBackupUI() {
  const on = backupPref() !== false;
  const box = $('#save-backup');
  if (box) box.checked = on;
  for (const [sel, key] of [['#modal-conflict .modal-b', 'conflict_b'], ['#modal-disk .modal-b', 'disk_b'], ['#modal-reformat .modal-b', 'reformat_b']]) {
    const n = $(sel);
    if (!n) continue;
    const k = on ? key : key + '_nobak';
    n.setAttribute('data-i18n', k);
    n.textContent = t(k) || n.textContent;
  }
}
// The first save asks. Resolves true / false (remembered), or null when dismissed (no save).
export function askBackup() {
  if (asking) return asking;
  const m = $('#modal-backup');
  m.classList.add('show');
  asking = new Promise(resolve => {
    m.onclick = e => {
      const act = e.target.closest('[data-act]')?.dataset.act;
      if (!act && e.target !== m) return;
      m.classList.remove('show');
      asking = null;
      if (act === 'keep' || act === 'direct') { setBackupPref(act === 'keep'); resolve(act === 'keep'); } else resolve(null);
    };
  });
  return asking;
}
