/**
 * outboxFlusher.js - re-sends payment legs left in the outbox (see paymentOutbox.js) until the
 * server answers. Separate from paymentOutbox.js so the storage has no dependency on
 * splitPayment.js (which writes to it) and the two never import each other.
 */
import { Client, Functions } from "appwrite";
import { recordPayment } from "./splitPayment";
import { isOffline, subscribeConnectivity } from "./connectivity";
import { addNeedsAttention, isInFlight, listPending, removePending } from "./paymentOutbox";

export const FLUSH_INTERVAL_MS = 20000;

function store() {
	return typeof window !== "undefined" ? window.localStorage : null;
}

/**
 * Re-sends every pending leg once. Stops at the first transport failure (still offline - no
 * point hammering). Returns { saved, refused, stillPending }.
 */
export async function flushOutbox({ functions, storage = store(), send = recordPayment } = {}) {
	const out = { saved: 0, refused: 0, stillPending: 0 };
	if (!storage) return out;
	// A leg the register is still retrying in the foreground is its business, not ours.
	const pending = listPending(storage).filter((leg) => !isInFlight(leg.legId));
	for (let i = 0; i < pending.length; i++) {
		const leg = pending[i];
		let result;
		try {
			result = await send({ functions, ...leg });
		} catch (err) {
			out.stillPending = pending.length - i;
			return out;
		}
		removePending(leg.legId, storage);
		if (result && result.ok) {
			out.saved += 1;
			console.warn(`[outbox] saved queued ${leg.method} payment ${leg.legId} on ${leg.transactionId}`);
		} else {
			out.refused += 1;
			addNeedsAttention(leg, result?.error, storage);
			console.error(`[outbox] server refused queued ${leg.method} payment ${leg.legId}:`, result?.error);
		}
	}
	return out;
}

/** Starts the background flusher. Call once, at the app root. Returns a stop function. */
export function startOutboxFlusher({ endpoint = "https://api.cloud.shotty.tech/v1", project = "68f2ac7b00002e7563a8" } = {}) {
	const functions = new Functions(new Client().setEndpoint(endpoint).setProject(project));
	let running = false;
	const run = async () => {
		if (running || isOffline() || listPending().length === 0) return;
		running = true;
		try {
			await flushOutbox({ functions });
		} finally {
			running = false;
		}
	};
	const timer = setInterval(run, FLUSH_INTERVAL_MS);
	const unsubscribe = subscribeConnectivity((up) => {
		if (up) run();
	});
	setTimeout(run, 3000);
	return () => {
		clearInterval(timer);
		unsubscribe();
	};
}
