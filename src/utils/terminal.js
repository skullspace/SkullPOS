/**
 * terminal.js - reports this till / kiosk to the admin app's Terminals screen, and carries out a
 * remote sign-in or sign-out sent from there. Server side: the Terminal-Heartbeat function
 * (source: ShottyTicketing repo, appwrite-functions/terminals).
 *
 * Every 15 s while signed out and 60 s while signed in (the server says which), this sends the
 * terminal's id + secret, the build, LIVE/TEST, and - when signed in - the current Appwrite session
 * id, which the server checks against the caller's real sessions before showing anyone as signed in.
 *
 * Identity: one random id + secret per browser, kept in localStorage. A bar till and a self-checkout kiosk are the same terminal in two modes (see currentKind). Clearing site data makes it a new terminal; "Forget" the old one in the admin app.
 *
 * Commands that come back:
 *   signout - like the Logout button. Waits while a sale is in progress (anything in the cart, a
 *             split sale open, an unconfirmed charge); the server ends the session itself after
 *             90 s if the till is still busy.
 *   signin  - a one-time 2-minute token for a dedicated per-terminal account in the PIN Payment
 *             Access team, plus the PIN mode to run in (label, kiosk or not, bartender). Exchanged
 *             with account.createSession, then the page reloads into /pos or /self-checkout.
 *
 * Deliberately touches no payment code. A failed report is logged and retried, never shown.
 */
import { Account, Client, Functions } from "appwrite";
import { getPinMode, setPinMode, clearPinMode } from "./pin";
import { isTestEnvironment } from "./environment";

export const TERMINAL_HEARTBEAT_FUNCTION_ID = "terminal-heartbeat";
/** Realtime channel of this terminal's "report in now" signal (see startTerminalHeartbeat). */
export const signalChannel = (terminalId) =>
	`databases.67c9ffd9003d68236514.collections.terminal_signals.documents.${terminalId}`;
const ENDPOINT = "https://api.cloud.shotty.tech/v1";
const PROJECT = "68f2ac7b00002e7563a8";
const IDENTITY_KEY_PREFIX = "skullpos_terminal_";

export const DEFAULT_SIGNED_OUT_SEC = 15;
export const DEFAULT_SIGNED_IN_SEC = 60;
export const RETRY_MIN_SEC = 15;
export const RETRY_MAX_SEC = 300;
/** A delivered sign-in waits at most this long for a sale to finish (its token lives 120 s). */
export const SIGNIN_WAIT_MAX_MS = 100000;

/** The build that is running. CRA bakes this in from package.json at build time. */
export const APP_VERSION = process.env.REACT_APP_VERSION || "dev";

/**
 * Whether a sale is in progress on this screen. Set by pos.js and selfCheckout.js from their own
 * state; read here so a remote sign-out or sign-in never lands mid-sale.
 */
let busy = false;
export function setTerminalBusy(value) {
	busy = !!value;
}
export function isTerminalBusy() {
	return busy;
}

/**
 * Accounts that remote sign-in creates are named term-<terminalId> and carry a placeholder
 * @terminal.invalid address. They are PIN-mode sessions, not staff Google logins, so App.js's
 * domain check must not treat that address as a Google account (it would log the till straight
 * back out for not being @skullspace.ca).
 */
export function isRemoteTerminalAccount(acct) {
	if (!acct) return false;
	return String(acct.$id || "").startsWith("term-") || /@terminal\.invalid$/i.test(String(acct.email || ""));
}

function hex(bytes) {
	const buf = new Uint8Array(bytes);
	window.crypto.getRandomValues(buf);
	return Array.from(buf, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** This browser's identity for `kind`, created on first use. Null if storage is unavailable. */
export function getIdentity(kind, storage = window.localStorage) {
	try {
		const key = IDENTITY_KEY_PREFIX + kind;
		const saved = JSON.parse(storage.getItem(key) || "null");
		if (saved && /^[a-f0-9]{20}$/.test(saved.terminalId) && /^[a-f0-9]{64}$/.test(saved.secret)) return saved;
		const identity = { terminalId: hex(10), secret: hex(32) };
		storage.setItem(key, JSON.stringify(identity));
		return identity;
	} catch (err) {
		return null;
	}
}

/**
 * The terminal kind this browser reports as: always "till". A bar till and a self-checkout kiosk
 * are the same SkullPOS terminal in two modes, so one browser is one entry on the Terminals
 * screen whichever screen it is on; the mode travels as `selfCheckout` in each report. (Before
 * 0.5.1 a kiosk reported under a second "kiosk" identity, which split one device into two entries
 * and stranded a remote sign-in queued on the one that went quiet.)
 */
export function currentKind() {
	return "till";
}

/** What this screen is signed in as, from the Appwrite account and the stored PIN mode. */
export function describeState(acct, pinMode) {
	const signedIn = !!acct && (!!pinMode || (!!acct.email && !isRemoteTerminalAccount(acct)));
	return {
		signedIn,
		label: pinMode?.label || acct?.name || acct?.email || null,
		bartenderId: pinMode?.bartenderId || null,
		selfCheckout: !!pinMode?.selfCheckout,
	};
}

/**
 * One report. `deps` are injected so the rules are testable without a browser or a server.
 * Returns { nextSec, action } where action is null, "signedOut" or "signedIn" - the caller decides
 * how to move the page (the real one reloads).
 */
export async function beatOnce(deps) {
	const kind = deps.getKind();
	const identity = deps.getIdentity(kind);
	if (!identity) return { nextSec: RETRY_MAX_SEC, action: null };

	const state = await deps.getState();
	const sessionId = state.signedIn ? await deps.getSessionId() : null;
	// Set just before a remote-update reload; sent once from the reloaded page so the admin app
	// sees the update land (and the new version it is now running).
	const ack = deps.takeAck ? deps.takeAck() : null;
	const res = await deps.execute({
		...(ack ? { ack } : {}),
		terminalId: identity.terminalId,
		secret: identity.secret,
		kind,
		appVersion: deps.appVersion || APP_VERSION,
		environment: deps.isTest ? "test" : "live",
		platform: deps.platform || "SkullPOS web",
		// What the page believes, even if the session is already gone server-side: that is exactly
		// when a sign-out still has to be delivered.
		signedIn: state.signedIn,
		sessionId,
		label: state.label,
		bartenderId: state.bartenderId,
		selfCheckout: state.selfCheckout,
	});

	const fallback = state.signedIn ? DEFAULT_SIGNED_IN_SEC : DEFAULT_SIGNED_OUT_SEC;
	const nextSec = Number(res?.intervalSec) > 0 ? Number(res.intervalSec) : fallback;
	const cmd = res?.command;
	if (!cmd) return { nextSec, action: null };

	if (cmd.type === "signout") {
		if (!state.signedIn) return { nextSec: 1, action: null };
		if (deps.isBusy()) return { nextSec: 5, action: null };
		await deps.signOut();
		return { nextSec: 1, action: "signedOut" };
	}

	if (cmd.type === "update") {
		// Reload onto the latest build, but never mid-sale: try again shortly while busy (the
		// command waits server-side for up to two hours). A repeat of an update this page already
		// reloaded for means the confirmation got lost - send it again rather than reload again.
		if (deps.alreadyUpdated && deps.alreadyUpdated(cmd.id)) {
			deps.markUpdating(cmd.id);
			return { nextSec: 1, action: null };
		}
		if (deps.isBusy()) return { nextSec: 10, action: null };
		deps.markUpdating(cmd.id);
		return { nextSec, action: "update" };
	}

	if (cmd.type === "signin") {
		// One-shot: the server already cleared it, so it is used now or never.
		const started = deps.now();
		while (deps.isBusy()) {
			if (deps.now() - started >= SIGNIN_WAIT_MAX_MS) {
				console.warn("[terminal] remote sign-in dropped: a sale was still in progress");
				return { nextSec, action: null };
			}
			await deps.sleep(1000);
		}
		await deps.signIn(cmd.userId, cmd.secret, cmd.pinMode || null);
		return { nextSec: 1, action: "signedIn" };
	}

	return { nextSec, action: null };
}

const UPDATE_ACK_KEY = "skullpos_terminal_update_ack";
const UPDATED_FOR_KEY = "skullpos_terminal_updated_for";

/**
 * Remembers a remote update across its own reload (sessionStorage: this tab only). markUpdating
 * saves the command id twice - once as the confirmation to send from the reloaded page (takeAck
 * reads it once), once as "already reloaded for this one" so a repeat doesn't reload again.
 */
export function updateAckStore(storage) {
	const get = (key) => {
		try {
			return storage.getItem(key);
		} catch (err) {
			return null;
		}
	};
	return {
		markUpdating: (id) => {
			try {
				storage.setItem(UPDATE_ACK_KEY, id);
				storage.setItem(UPDATED_FOR_KEY, id);
			} catch (err) {
				// no storage: the update still happens, the admin app just won't see it confirmed
			}
		},
		takeAck: () => {
			const id = get(UPDATE_ACK_KEY);
			if (id) {
				try {
					storage.removeItem(UPDATE_ACK_KEY);
				} catch (err) {
					// ignore
				}
			}
			return id;
		},
		alreadyUpdated: (id) => get(UPDATED_FOR_KEY) === id,
	};
}

/** Starts reporting from this browser. Returns a stop function. Call once, at the app root. */
export function startTerminalHeartbeat() {
	const client = new Client().setEndpoint(ENDPOINT).setProject(PROJECT);
	const account = new Account(client);
	const functions = new Functions(client);

	const deps = {
		isTest: isTestEnvironment,
		platform: (typeof navigator !== "undefined" && navigator.userAgent ? navigator.userAgent : "SkullPOS web").slice(0, 64),
		getKind: () => currentKind(),
		getIdentity: (kind) => getIdentity(kind),
		getState: async () => {
			let acct = null;
			try {
				acct = await account.get();
			} catch (err) {
				acct = null;
			}
			return describeState(acct, getPinMode());
		},
		getSessionId: async () => {
			try {
				const session = await account.getSession({ sessionId: "current" });
				return session?.$id || null;
			} catch (err) {
				return null;
			}
		},
		execute: async (body) => {
			const execution = await functions.createExecution({
				functionId: TERMINAL_HEARTBEAT_FUNCTION_ID,
				body: JSON.stringify(body),
				async: false,
			});
			let parsed = {};
			try {
				parsed = JSON.parse(execution.responseBody || "{}");
			} catch (err) {
				parsed = {};
			}
			if (execution.status !== "completed" || execution.responseStatusCode >= 400) {
				throw new Error(parsed.error || `terminal heartbeat ${execution.status} (${execution.responseStatusCode})`);
			}
			return parsed;
		},
		isBusy: isTerminalBusy,
		signOut: async () => {
			try {
				await account.deleteSession({ sessionId: "current" });
			} catch (err) {
				// already ended server-side
			}
			clearPinMode();
		},
		signIn: async (userId, secret, pinMode) => {
			try {
				await account.deleteSession({ sessionId: "current" });
			} catch (err) {
				// nothing open
			}
			await account.createSession({ userId, secret });
			if (pinMode) setPinMode(pinMode.label, pinMode.selfCheckout, pinMode.bartenderId);
			else clearPinMode();
		},
		sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
		now: () => Date.now(),
		...updateAckStore(window.sessionStorage),
	};

	let stopped = false;
	let timer = null;
	let retrySec = RETRY_MIN_SEC;
	let running = false;
	let pokedWhileRunning = false;

	const schedule = (sec) => {
		if (stopped) return;
		if (timer) clearTimeout(timer);
		timer = setTimeout(tick, sec * 1000);
	};

	// Admin-Terminals touches this terminal's signal doc (read("any"), so a signed-out till can
	// subscribe too) whenever it queues a command: report in right away instead of at the next
	// timed report. Polling keeps running underneath as the fallback.
	const onPoke = () => {
		if (running) pokedWhileRunning = true;
		else schedule(0);
	};
	const channels = [getIdentity(currentKind())].filter(Boolean).map((identity) => signalChannel(identity.terminalId));
	const unsubscribers = [];
	if (channels.length) {
		try {
			unsubscribers.push(client.subscribe(channels, onPoke));
		} catch (err) {
			console.warn(`[terminal] realtime unavailable, polling only: ${err?.message || err}`);
		}
	}

	const tick = async () => {
		if (stopped) return;
		if (running) {
			pokedWhileRunning = true;
			return;
		}
		running = true;
		let nextSec;
		try {
			const out = await beatOnce(deps);
			nextSec = out.nextSec;
			retrySec = RETRY_MIN_SEC;
			if (out.action === "signedOut") {
				console.warn("[audit] signed out remotely from the admin app");
				window.location.assign("/login?error=remote_signout");
				return;
			}
			if (out.action === "update") {
				console.warn("[audit] updating to the latest build (remote update from the admin app)");
				// A normal reload revalidates index.html, which names the new hashed bundle.
				window.location.reload();
				return;
			}
			if (out.action === "signedIn") {
				console.warn("[audit] signed in remotely from the admin app");
				window.location.assign(getPinMode()?.selfCheckout ? "/self-checkout" : "/pos");
				return;
			}
		} catch (err) {
			console.warn(`[terminal] report failed: ${err?.message || err}`);
			nextSec = retrySec;
			retrySec = Math.min(retrySec * 2, RETRY_MAX_SEC);
		}
		running = false;
		if (pokedWhileRunning) {
			pokedWhileRunning = false;
			nextSec = Math.min(nextSec, 0.2);
		}
		schedule(nextSec);
	};

	schedule(2);
	return () => {
		stopped = true;
		if (timer) clearTimeout(timer);
		for (const unsubscribe of unsubscribers) {
			try {
				unsubscribe();
			} catch (err) {
				// already closed
			}
		}
	};
}
