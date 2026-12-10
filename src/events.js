// In-process event bus. Ticket code emits events; channels (Teams, WhatsApp, push), AI triage and
// automation subscribe. Keeps those modules out of tickets.js and avoids circular imports.
import { EventEmitter } from 'node:events';

export const bus = new EventEmitter();
bus.setMaxListeners(50);

// Listeners run after the request that caused the event; a failing listener never breaks it.
export function emit(event, payload) {
  for (const fn of bus.listeners(event)) {
    setImmediate(async () => {
      try { await fn(payload); } catch (e) { console.error(`[events] ${event} listener failed:`, e.message); }
    });
  }
}
