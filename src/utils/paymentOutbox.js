/**
 * paymentOutbox.js - payment legs that must not be lost to a dropped connection.
 *
 * THE PROBLEM. A card is charged on the reader, then Transaction-RecordPayment has to be told so.
 * If the internet drops in between, the money is captured and the sale isn't recorded - the
 * "card charged, not saved" latch that used to need a human after about two seconds of retries.
 *
 * WHY WAITING IS SAFE. Every leg carries a `legId` idempotency key and Transaction-RecordPayment
 * de-duplicates on it (see the DEPLOY COUPLING note in splitPayment.js). Sending the same leg
 * again - a minute later, or after a page reload - can never apply it twice.
 *
 * WHAT THIS DOES. recordPaymentWithRetry writes each leg here (localStorage) before its first
 * attempt and removes it once the server answers. If the connection doesn't come back within the
 * foreground wait, the leg stays here, and the flusher started at the app root keeps re-sending it
 * - on load, when connectivity returns, and every 20 s - until the server answers. The offline
 * banner shows what is waiting, so nobody charges the card again.
 *
 * A leg the server REFUSES (a clean `{ok:false}`) is never retried: it moves to `needsAttention`,
 * shown on the banner until a human dismisses it, because for a card leg that means money was
 * taken and something needs sorting out by hand.
 */

const OUTBOX_KEY = "skullpos_payment_outbox";
const ATTENTION_KEY = "skullpos_payment_needs_attention";

const listeners = new Set();

/** Legs a foreground recordPaymentWithRetry is still working on; the flusher leaves them alone. */
const inFlight = new Set();
export function markInFlight(legId) {
	inFlight.add(legId);
}
export function clearInFlight(legId) {
	inFlight.delete(legId);
}
export function isInFlight(legId) {
	return inFlight.has(legId);
}

function read(key, storage) {
	try {
		const parsed = JSON.parse(storage.getItem(key) || "[]");
		return Array.isArray(parsed) ? parsed : [];
	} catch (err) {
		return [];
	}
}

function write(key, list, storage) {
	try {
		storage.setItem(key, JSON.stringify(list));
	} catch (err) {
		// storage full/blocked: the in-flight foreground retry still protects this leg
	}
	for (const listener of listeners) {
		try {
			listener();
		} catch (e) {
			console.error("outbox listener failed", e);
		}
	}
}

function store() {
	return typeof window !== "undefined" ? window.localStorage : null;
}

export function subscribeOutbox(listener) {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

export function listPending(storage = store()) {
	return storage ? read(OUTBOX_KEY, storage) : [];
}

export function listNeedsAttention(storage = store()) {
	return storage ? read(ATTENTION_KEY, storage) : [];
}

/** Adds (or refreshes) a leg, keyed by legId. */
export function addPending(leg, storage = store()) {
	if (!storage || !leg?.legId) return;
	const entry = {
		legId: leg.legId,
		transactionId: leg.transactionId,
		method: leg.method,
		amount: leg.amount,
		giftcardId: leg.giftcardId || null,
		paymentIntentId: leg.paymentIntentId || null,
		createdAt: leg.createdAt || new Date().toISOString(),
	};
	write(OUTBOX_KEY, [...read(OUTBOX_KEY, storage).filter((l) => l.legId !== leg.legId), entry], storage);
}

export function removePending(legId, storage = store()) {
	if (!storage) return;
	const list = read(OUTBOX_KEY, storage);
	if (list.some((l) => l.legId === legId)) write(OUTBOX_KEY, list.filter((l) => l.legId !== legId), storage);
}

export function addNeedsAttention(leg, error, storage = store()) {
	if (!storage) return;
	const entry = { ...leg, error: String(error || "refused"), at: new Date().toISOString() };
	write(ATTENTION_KEY, [...read(ATTENTION_KEY, storage).filter((l) => l.legId !== leg.legId), entry], storage);
}

export function dismissNeedsAttention(legId, storage = store()) {
	if (!storage) return;
	write(ATTENTION_KEY, read(ATTENTION_KEY, storage).filter((l) => l.legId !== legId), storage);
}

