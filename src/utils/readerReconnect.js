/**
 * readerReconnect.js - gets the card reader back after it drops.
 *
 * Stripe Terminal reports a dropped reader through onUnexpectedReaderDisconnect. The register used
 * to answer with a single re-discovery and no reconnect, so after a WiFi blip the till sat with no
 * reader until someone picked it again by hand. This keeps trying - quickly at first, then backing
 * off - skips attempts while the till is known to be offline, tries again the moment connectivity
 * returns, and stops as soon as one attempt connects.
 *
 * `attempt` does the actual discover + connect and resolves true on success. Kept free of React and
 * of Stripe so the retry rules are testable on their own (readerReconnect.test.js).
 */
export const RECONNECT_DELAYS_MS = [2000, 4000, 8000, 15000, 30000];

export function createReaderReconnector({
	attempt,
	isOffline = () => false,
	subscribe = () => () => {},
	delays = RECONNECT_DELAYS_MS,
	setTimer = setTimeout,
	clearTimer = clearTimeout,
}) {
	let stopped = true;
	let timer = null;
	let tries = 0;
	let busy = false;
	let unsubscribe = null;

	const schedule = () => {
		if (stopped) return;
		clearTimer(timer);
		timer = setTimer(tryOnce, delays[Math.min(tries, delays.length - 1)]);
	};

	async function tryOnce() {
		if (stopped || busy) return;
		if (isOffline()) {
			// No point dialing out; the connectivity subscription wakes us when it's back.
			schedule();
			return;
		}
		busy = true;
		tries += 1;
		let ok = false;
		try {
			ok = await attempt(tries);
		} catch (err) {
			ok = false;
		}
		busy = false;
		if (ok) stop();
		else schedule();
	}

	function start() {
		if (!stopped) return;
		stopped = false;
		tries = 0;
		unsubscribe = subscribe((up) => {
			if (up && !stopped) {
				clearTimer(timer);
				tryOnce();
			}
		});
		tryOnce();
	}

	function stop() {
		stopped = true;
		clearTimer(timer);
		timer = null;
		if (unsubscribe) unsubscribe();
		unsubscribe = null;
	}

	return { start, stop, isRunning: () => !stopped, tries: () => tries };
}
