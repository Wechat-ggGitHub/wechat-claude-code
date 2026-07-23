import { WeChatApi } from './api.js';
import { loadSyncBuf, saveSyncBuf } from './sync-buf.js';
import { logger } from '../logger.js';
import type { WeixinMessage } from './types.js';

const SESSION_EXPIRED_ERRCODE = -14;
const SESSION_EXPIRED_PAUSE_MS = 60 * 60 * 1000; // 1 hour
const BACKOFF_THRESHOLD = 3;
const BACKOFF_LONG_MS = 30_000;
const BACKOFF_SHORT_MS = 3_000;

// Heuristic detection of a silently-lapsed login state.
//
// The ilink bot login state can expire without any error code (typically
// overnight): the token still authenticates and getUpdates keeps returning
// HTTP 200, but the server stops delivering messages. A/B comparing a valid
// vs. an expired token showed the only reliable difference in that state:
//   healthy idle : msgs === []    AND get_updates_buf is a non-empty string
//   expired      : msgs is ABSENT AND get_updates_buf is empty/missing
// (ret is undefined in both cases, so ret cannot be used to tell them apart.)
//
// We require several consecutive expired-shaped responses before alerting so a
// one-off network blip never trips it. A genuinely idle-but-healthy session
// always carries a fresh buf, so quiet nights do not false-positive.
const EXPIRED_SHAPE_THRESHOLD = 3;

export interface MonitorCallbacks {
  onMessage: (msg: WeixinMessage) => Promise<void>;
  onSessionExpired: () => void;
  /** Fired once when the login state appears to have silently lapsed. */
  onSessionLikelyExpired?: () => void;
}

export function createMonitor(api: WeChatApi, callbacks: MonitorCallbacks) {
  const controller = new AbortController();
  let stopped = false;
  const recentMsgIds = new Set<number>();
  const MAX_MSG_IDS = 1000;

  async function run(): Promise<void> {
    let consecutiveFailures = 0;
    let expiredShapeStreak = 0;
    let expiryAlerted = false;

    while (!controller.signal.aborted) {
      try {
        const buf = loadSyncBuf();
        logger.debug('Polling for messages', { hasBuf: buf.length > 0 });

        const resp = await api.getUpdates(buf || undefined);

        if (resp.ret === SESSION_EXPIRED_ERRCODE) {
          logger.warn('Session expired, pausing for 1 hour');
          callbacks.onSessionExpired();
          await sleep(SESSION_EXPIRED_PAUSE_MS, controller.signal);
          consecutiveFailures = 0;
          continue;
        }

        if (resp.ret !== undefined && resp.ret !== 0) {
          logger.warn('getUpdates returned error', { ret: resp.ret, retmsg: resp.retmsg });
        }

        // Heuristic login-expiry detection: an expired session returns
        // neither a msgs field nor a fresh cursor. A healthy poll always
        // carries one (idle -> msgs:[] + buf; active -> msgs:[...]).
        const looksExpired = resp.msgs === undefined && !resp.get_updates_buf;
        if (looksExpired) {
          expiredShapeStreak++;
          if (expiredShapeStreak >= EXPIRED_SHAPE_THRESHOLD && !expiryAlerted) {
            expiryAlerted = true;
            logger.warn('Login state appears to have silently expired', { consecutive: expiredShapeStreak });
            try {
              callbacks.onSessionLikelyExpired?.();
            } catch (err) {
              logger.warn('onSessionLikelyExpired handler threw', { error: err instanceof Error ? err.message : String(err) });
            }
          }
        } else {
          expiredShapeStreak = 0;
          expiryAlerted = false;
        }
        // Save the new sync buffer regardless of ret
        if (resp.get_updates_buf) {
          saveSyncBuf(resp.get_updates_buf);
        }

        // Process messages (with deduplication)
        const messages = resp.msgs ?? [];
        if (messages.length > 0) {
          logger.info('Received messages', { count: messages.length });
          for (const msg of messages) {
            // Skip already-processed messages
            if (msg.message_id && recentMsgIds.has(msg.message_id)) {
              continue;
            }
            if (msg.message_id) {
              recentMsgIds.add(msg.message_id);
              if (recentMsgIds.size > MAX_MSG_IDS) {
                // Evict oldest half (Set iterates in insertion order)
                const iter = recentMsgIds.values();
                const toDelete: number[] = [];
                for (let i = 0; i < MAX_MSG_IDS / 2; i++) {
                  const { value } = iter.next();
                  if (value !== undefined) toDelete.push(value);
                }
                for (const id of toDelete) recentMsgIds.delete(id);
              }
            }
            // Fire-and-forget: don't block the polling loop on message processing
            // This allows permission responses (y/n) to be received while a query is running
            callbacks.onMessage(msg).catch((err) => {
              const msg2 = err instanceof Error ? err.message : String(err);
              logger.error('Error processing message', { error: msg2, messageId: msg.message_id });
            });
          }
        }

        consecutiveFailures = 0;
      } catch (err) {
        if (controller.signal.aborted) {
          break;
        }

        consecutiveFailures++;
        const errorMsg = err instanceof Error ? err.message : String(err);
        logger.error('Monitor error', { error: errorMsg, consecutiveFailures });

        const backoff = consecutiveFailures >= BACKOFF_THRESHOLD ? BACKOFF_LONG_MS : BACKOFF_SHORT_MS;
        logger.info(`Backing off ${backoff}ms`, { consecutiveFailures });
        await sleep(backoff, controller.signal);
      }
    }

    stopped = true;
    logger.info('Monitor stopped');
  }

  function stop(): void {
    if (!controller.signal.aborted) {
      logger.info('Stopping monitor...');
      controller.abort();
    }
  }

  return { run, stop };
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }

    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
}
