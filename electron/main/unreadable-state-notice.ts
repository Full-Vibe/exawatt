import { BrowserWindow, shell } from 'electron';
import path from 'path';
import { configureUnreadableStateNotice } from './persisted-state-file';
import { postNativeNotification } from './permissions/runtime';

function showApp(): void {
  const win = BrowserWindow.getAllWindows().find(
    candidate => !candidate.isDestroyed()
  );
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

/**
 * Saved state that stays unreadable across a retry is shown once per launch
 * as a system notification (BUG-247). Clicking it reveals the file, which is
 * where the operator fixes a permission or a stray directory. It posts through
 * the one notification path, so a Mac that never allowed notifications sees
 * the primer first instead of a bare system prompt (ENG-045).
 *
 * A damaged file that was set aside (BUG-359) is announced the same way, once
 * per launch. Clicking that one brings the app forward, where the choice to
 * restore the saved copy or start fresh is made.
 */
export function installUnreadableStateNotice(productName: string): void {
  configureUnreadableStateNotice(notice => {
    if (notice.damaged) {
      void postNativeNotification({
        reason: `${productName} found damaged ${notice.label}. Allow notifications and it can tell you when that happens.`,
        options: {
          title: `${productName} found damaged ${notice.label}`,
          body: `The damaged file is kept. Open ${productName} to restore your saved copy or start fresh.`,
        },
        onClick: showApp,
      });
      return;
    }
    void postNativeNotification({
      reason: `${productName} can't read its ${notice.label}. Allow notifications and it can tell you when that happens.`,
      options: {
        title: `${productName} can't read its ${notice.label}`,
        body: `${path.basename(notice.file)}: ${notice.detail}. It stays as it is, and new changes wait until it can be read.`,
      },
      onClick: () => shell.showItemInFolder(notice.file),
    });
  });
}
