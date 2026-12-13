/**
 * The till's side of the admin app's Terminals screen. Two rules carry money: a remote command
 * never lands while a sale is in progress, and a remotely signed-in till is never mistaken for a
 * Google login (App.js would log it straight back out).
 */
import {
	beatOnce,
	currentKind,
	describeState,
	getIdentity,
	isRemoteTerminalAccount,
	setTerminalBusy,
	isTerminalBusy,
	updateAckStore,
} from "./terminal";

function memoryStorage() {
	const m = new Map();
	return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)) };
}

beforeAll(() => {
	if (!window.crypto) window.crypto = {};
	if (!window.crypto.getRandomValues) {
		window.crypto.getRandomValues = (arr) => {
			for (let i = 0; i < arr.length; i++) arr[i] = Math.floor(Math.random() * 256);
			return arr;
		};
	}
});

function makeDeps({ state = {}, response = {}, busy = false, kind = "till" } = {}) {
	let clock = 0;
	const deps = {
		sent: [],
		getKind: () => kind,
		getIdentity: () => ({ terminalId: "a".repeat(20), secret: "b".repeat(64) }),
		getState: async () => ({ signedIn: false, label: null, bartenderId: null, selfCheckout: false, ...state }),
		getSessionId: async () => "sess1",
		execute: jest.fn(async (body) => {
			deps.sent.push(body);
			return response;
		}),
		isBusy: () => busy,
		signOut: jest.fn(async () => {}),
		signIn: jest.fn(async () => {}),
		sleep: async (ms) => {
			clock += ms;
		},
		now: () => clock,
		isTest: true,
		appVersion: "0.2.0",
	};
	return deps;
}

describe("identity", () => {
	test("is created once and then reused", () => {
		const storage = memoryStorage();
		const till = getIdentity("till", storage);
		expect(till.terminalId).toMatch(/^[a-f0-9]{20}$/);
		expect(till.secret).toMatch(/^[a-f0-9]{64}$/);
		expect(getIdentity("till", storage)).toEqual(till);
	});

	test("a till and a self-checkout kiosk are one terminal: the kind never changes with the mode", () => {
		// The mode is reported as `selfCheckout` instead (see describeState).
		expect(currentKind({ pinMode: { selfCheckout: true }, pathname: "/self-checkout" })).toBe("till");
		expect(currentKind({ pinMode: null, pathname: "/login" })).toBe("till");
		expect(currentKind({ pinMode: { selfCheckout: false }, pathname: "/pos" })).toBe("till");
		expect(describeState({ $id: "term-x", email: "x@terminal.invalid" }, { label: "Kiosk", selfCheckout: true }).selfCheckout).toBe(true);
	});
});

describe("who is signed in", () => {
	test("a remote terminal account is not a Google login", () => {
		const acct = { $id: "term-" + "a".repeat(20), email: "a".repeat(20) + "@terminal.invalid" };
		expect(isRemoteTerminalAccount(acct)).toBe(true);
		expect(isRemoteTerminalAccount({ $id: "x", email: "ev@skullspace.ca" })).toBe(false);
		expect(isRemoteTerminalAccount(null)).toBe(false);
		// Without a PIN mode it is not a usable session...
		expect(describeState(acct, null).signedIn).toBe(false);
		// ...with one it is, labelled from the PIN mode.
		expect(describeState(acct, { label: "Sam", bartenderId: "b1" })).toEqual({ signedIn: true, label: "Sam", bartenderId: "b1", selfCheckout: false });
	});

	test("staff Google login and anonymous PIN session", () => {
		expect(describeState({ $id: "u", email: "ev@skullspace.ca", name: "Ev" }, null)).toMatchObject({ signedIn: true, label: "Ev" });
		expect(describeState({ $id: "anon" }, { label: "Cashier 1" })).toMatchObject({ signedIn: true, label: "Cashier 1" });
		expect(describeState({ $id: "anon" }, null).signedIn).toBe(false);
		expect(describeState(null, { label: "x" }).signedIn).toBe(false);
	});
});

describe("beatOnce", () => {
	test("reports kind, version, mode and the session", async () => {
		const deps = makeDeps({ state: { signedIn: true, label: "Sam", bartenderId: "b1" }, response: { intervalSec: 60 } });
		const out = await beatOnce(deps);
		expect(out.nextSec).toBe(60);
		expect(deps.sent[0]).toMatchObject({ kind: "till", appVersion: "0.2.0", environment: "test", signedIn: true, sessionId: "sess1", bartenderId: "b1" });
	});

	test("signout lands when idle", async () => {
		const deps = makeDeps({ state: { signedIn: true }, response: { command: { id: "c1", type: "signout" } } });
		expect((await beatOnce(deps)).action).toBe("signedOut");
		expect(deps.signOut).toHaveBeenCalled();
	});

	test("signout waits while the cart has a sale in it", async () => {
		const deps = makeDeps({ state: { signedIn: true }, busy: true, response: { command: { id: "c1", type: "signout" } } });
		const out = await beatOnce(deps);
		expect(deps.signOut).not.toHaveBeenCalled();
		expect(out).toEqual({ nextSec: 5, action: null });
	});

	test("signin exchanges the token with its PIN mode", async () => {
		const pinMode = { label: "Sam", selfCheckout: false, bartenderId: "b1" };
		const deps = makeDeps({ response: { command: { id: "c2", type: "signin", userId: "term-x", secret: "tok", pinMode } } });
		expect((await beatOnce(deps)).action).toBe("signedIn");
		expect(deps.signIn).toHaveBeenCalledWith("term-x", "tok", pinMode);
	});

	test("signin never interrupts a sale that doesn't finish", async () => {
		const deps = makeDeps({ busy: true, response: { command: { id: "c2", type: "signin", userId: "u", secret: "t" } } });
		expect((await beatOnce(deps)).action).toBeNull();
		expect(deps.signIn).not.toHaveBeenCalled();
	});

	test("no identity (storage blocked): nothing is sent", async () => {
		const deps = makeDeps();
		deps.getIdentity = () => null;
		await beatOnce(deps);
		expect(deps.execute).not.toHaveBeenCalled();
	});
});

describe("remote update", () => {
	const withStore = (deps) => {
		const m = new Map();
		const s = { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
		Object.assign(deps, updateAckStore(s));
		return deps;
	};
	const update = { command: { id: "u1", type: "update" } };

	test("waits while a sale is in progress", async () => {
		const deps = withStore(makeDeps({ busy: true, response: update }));
		expect(await beatOnce(deps)).toEqual({ nextSec: 10, action: null });
		expect(deps.alreadyUpdated("u1")).toBe(false);
	});

	test("reloads when idle, then confirms from the reloaded page with the new version", async () => {
		const deps = withStore(makeDeps({ response: update }));
		expect((await beatOnce(deps)).action).toBe("update");
		expect(deps.sent[0].ack).toBeUndefined();

		// the reloaded page's first report carries the confirmation, once
		deps.execute.mockImplementation(async (body) => {
			deps.sent.push(body);
			return {};
		});
		await beatOnce(deps);
		expect(deps.sent[1].ack).toBe("u1");
		await beatOnce(deps);
		expect(deps.sent[2].ack).toBeUndefined();
	});

	test("a repeat of an update it already reloaded for is confirmed again, not reloaded again", async () => {
		const deps = withStore(makeDeps({ response: update }));
		deps.markUpdating("u1");
		deps.takeAck(); // the confirmation was sent but its reply got lost
		expect((await beatOnce(deps)).action).toBeNull();
		expect(deps.takeAck()).toBe("u1");
	});
});

test("busy flag", () => {
	setTerminalBusy(true);
	expect(isTerminalBusy()).toBe(true);
	setTerminalBusy(false);
	expect(isTerminalBusy()).toBe(false);
});
