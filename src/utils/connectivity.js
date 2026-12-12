/**
 * connectivity.js - is this till actually able to reach the server right now?
 *
 * The register used to have no idea it was offline: every action just failed with whatever error
 * that call happened to produce. This keeps one shared answer that:
 *   - drops to offline at once on the browser's own `offline` event;
 *   - otherwise needs TWO failed probes in a row (a single slow request is not an outage);
 *   - comes back on the first successful probe, checked immediately on the browser's `online`.
 *
 * The probe is a `no-cors` fetch of the Appwrite health endpoint. An opaque response is enough to
 * prove the network path works, and - unlike a normal fetch - it can never fail for a CORS reason,
 * which would wrongly report a working till as offline and block its sales.
 *
 * Read by: checkout.js (refuses to START a sale while offline), the offline banner, the payment
 * outbox (flushes when connectivity returns) and the reader reconnect loop.
 */
import { useEffect, useState } from "react";

export const HEALTH_URL = "https://api.cloud.shotty.tech/v1/health/version";
export const PROBE_INTERVAL_MS = 15000;
const FAILURES_BEFORE_OFFLINE = 2;

let online = typeof navigator === "undefined" || navigator.onLine !== false;
let failures = 0;
const listeners = new Set();

export function isOffline() {
	return !online;
}

export function subscribeConnectivity(listener) {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

function setOnline(value) {
	if (value === online) return;
	online = value;
	for (const listener of listeners) {
		try {
			listener(online);
		} catch (err) {
			console.error("connectivity listener failed", err);
		}
	}
}

/** Feeds a probe result into the shared state. Exported for tests. */
export function recordProbe(ok) {
	if (ok) {
		failures = 0;
		setOnline(true);
	} else {
		failures += 1;
		if (failures >= FAILURES_BEFORE_OFFLINE) setOnline(false);
	}
}

/** Test helper: put the shared state back to a known value. */
export function resetConnectivityForTests(value = true) {
	online = value;
	failures = 0;
	listeners.clear();
}

async function defaultProbe() {
	const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
	const timer = controller ? setTimeout(() => controller.abort(), 6000) : null;
	try {
		await fetch(`${HEALTH_URL}?t=${Date.now()}`, { mode: "no-cors", cache: "no-store", signal: controller?.signal });
		return true;
	} catch (err) {
		return false;
	} finally {
		if (timer) clearTimeout(timer);
	}
}

/** Starts probing. Call once, at the app root. Returns a stop function. */
export function startConnectivityMonitor({ probe = defaultProbe, intervalMs = PROBE_INTERVAL_MS } = {}) {
	let stopped = false;
	let timer = null;

	const check = async () => {
		if (stopped) return;
		recordProbe(await probe());
		if (!stopped) {
			clearTimeout(timer);
			// Look again sooner while offline, so the till comes back as soon as the network does.
			timer = setTimeout(check, online ? intervalMs : Math.min(intervalMs, 5000));
		}
	};
	const onOffline = () => {
		failures = FAILURES_BEFORE_OFFLINE;
		setOnline(false);
	};
	const onOnline = () => check();

	window.addEventListener("offline", onOffline);
	window.addEventListener("online", onOnline);
	timer = setTimeout(check, 1000);
	return () => {
		stopped = true;
		clearTimeout(timer);
		window.removeEventListener("offline", onOffline);
		window.removeEventListener("online", onOnline);
	};
}

/** Resolves when connectivity is (back) up, or after `maxMs`, whichever is first. */
export function waitForOnlineOrTimeout(maxMs) {
	return new Promise((resolve) => {
		let done = false;
		const finish = () => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			unsubscribe();
			resolve();
		};
		const timer = setTimeout(finish, maxMs);
		const unsubscribe = subscribeConnectivity((isUp) => {
			if (isUp) finish();
		});
	});
}

/** React hook: true while the till can reach the server. */
export function useOnline() {
	const [value, setValue] = useState(online);
	useEffect(() => {
		setValue(online);
		return subscribeConnectivity(setValue);
	}, []);
	return value;
}
