// Notifications for finished, failed and approval-needed turns.
//
// Channels:
//   in-app     an SSE `notify` event; the open web app shows a browser
//              notification when its tab is hidden (desktop app: when the
//              window is not focused), so no server push is needed for it
//   web push   every device the user subscribed (Settings > Notifications),
//              encrypted to that device (webpush.mjs)
//   telegram   the existing bot message, for Telegram accounts (numeric ids)
//   ntfy       a topic URL the user set (notify-hooks.mjs)
//   webhook    a JSON POST to a URL the user set (notify-hooks.mjs)
//
// Settings (orchestrator.notify): which events notify, and how long a turn
// must take before "finished"/"failed" is worth a push (approvals always are).
// The in-app channel gets every event the settings allow; the page decides
// whether its tab is hidden.
//
// Push payloads carry an event type, a fixed headline ("Reply ready"), the
// chat's title (cut to 60 characters) and the chat id: never the prompt, the
// answer or a command. ntfy and webhooks get the same fields. Telegram
// keeps its existing message text (it is the
// user's own bot chat).
import { notifySettings } from './vault.mjs';
import { sendPush } from './webpush.mjs';
import { createHookSender } from './notify-hooks.mjs';
import { log as defaultLog } from './log.mjs';

export const HEADLINES = {
  done: 'Reply ready',
  failed: 'Reply failed',
  approval: 'Approval needed',
  approval_expired: 'Approval expired',
  test: 'Notifications are on',
};

/** Whether an event should notify, per the user's settings. */
export function shouldNotify(settings, ev, channel = 'push') {
  const s = notifySettings({ notify: settings });
  if (ev.type === 'test') return true;
  if (ev.type === 'approval' || ev.type === 'approval_expired') return s.approval;
  if (ev.type === 'done' || ev.type === 'failed') {
    if (!s[ev.type]) return false;
    // The open tab is told about every allowed event; it decides by visibility.
    if (channel === 'inapp') return true;
    return Number(ev.elapsedSec || 0) >= s.minDoneSec;
  }
  return false;
}

/** The push payload: no prompt or answer content, only a short chat title. */
export function pushPayload(ev) {
  return {
    type: ev.type,
    title: HEADLINES[ev.type] || 'Virelia',
    body: String(ev.sessionTitle || '').replace(/\s+/g, ' ').trim().slice(0, 60),
    sessionId: String(ev.sessionId || '').slice(0, 64),
    tag: `virelia-${ev.sessionId || 'all'}-${ev.type === 'approval_expired' ? 'approval' : ev.type}`,
  };
}

export function createNotifier({ vault, getVapid, broadcast = () => {}, telegram = null, fetchImpl = fetch, log = defaultLog, pushExtraHosts = [], hookSender = createHookSender() }) {
  async function pushToDevices(user, ev) {
    let vapid;
    try {
      vapid = getVapid();
    } catch (err) {
      log.warn('push_unavailable', { error: err.message });
      return { sent: 0, failed: 0 };
    }
    let subs = [];
    try {
      subs = vault.listPushSubscriptions(user.id, { withKeys: true });
    } catch {
      return { sent: 0, failed: 0 };
    }
    let sent = 0;
    let failed = 0;
    const payload = pushPayload(ev);
    await Promise.all(
      subs.map(async (sub) => {
        const r = await sendPush(sub, payload, vapid, {
          fetchImpl,
          urgency: ev.type === 'approval' ? 'high' : 'normal',
          subject: process.env.VIRELIA_PUSH_SUBJECT || undefined,
          extraHosts: pushExtraHosts,
        });
        if (r.ok) {
          sent++;
          try {
            vault.touchPushSubscription(user.id, sub.id);
          } catch {}
          return;
        }
        failed++;
        log.warn('push_failed', { uid: user.id, device: sub.id, status: r.status, error: r.error || '', gone: r.gone });
        if (r.gone) {
          try {
            vault.removePushSubscription(user.id, { id: sub.id });
          } catch {}
        }
      }),
    );
    return { sent, failed };
  }

  async function sendHooks(user, ev, opts = {}) {
    let hooks = {};
    try {
      hooks = vault.getNotifyHooks ? vault.getNotifyHooks(user.id) : {};
    } catch {
      return {};
    }
    if (!hooks.ntfy?.url && !hooks.webhook?.url) return {};
    const out = await hookSender.send(user.id, hooks, pushPayload(ev), opts);
    for (const [kind, r] of Object.entries(out)) {
      if (!r.ok && !r.skipped) log.warn('hook_failed', { uid: user.id, hook: kind, status: r.status || 0, error: r.error || '' });
    }
    return out;
  }

  /**
   * ev: {type: done|failed|approval|approval_expired|test, sessionId,
   *      sessionTitle, elapsedSec, origin, telegramText}
   */
  async function notify(user, profile, ev) {
    const settings = profile?.orchestrator?.notify;
    const out = { inapp: false, push: { sent: 0, failed: 0 }, telegram: false, hooks: {} };
    if (shouldNotify(settings, ev, 'inapp')) {
      // The page also gets the duration, to pick a good moment to offer notifications.
      broadcast(user.id, 'notify', { ...pushPayload(ev), elapsedSec: Math.round(Number(ev.elapsedSec || 0)) });
      out.inapp = true;
    }
    if (shouldNotify(settings, ev, 'push')) {
      [out.push, out.hooks] = await Promise.all([pushToDevices(user, ev).catch(() => ({ sent: 0, failed: 1 })), sendHooks(user, ev).catch(() => ({}))]);
      if (
        telegram &&
        ev.telegramText &&
        ev.origin !== 'telegram' &&
        profile?.orchestrator?.notifyTelegramLongJobs !== false &&
        /^\d+$/.test(String(user.id))
      ) {
        telegram(Number(user.id), ev.telegramText).catch(() => {});
        out.telegram = true;
      }
    }
    return out;
  }

  return { notify, pushToDevices, sendHooks, hookStatus: (uid) => hookSender.status(uid), resetHook: (uid, kind) => hookSender.reset(uid, kind) };
}
