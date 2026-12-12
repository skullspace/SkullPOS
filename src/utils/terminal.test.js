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
	test("is created once per kind and then reused", () => {
		const storage = memoryStorage();
		const till = getIdentity("till", storage);
		expect(till.terminalId).toMatch(/^[a-f0-9]{20}$/);
		expect(till.secret).toMatch(/^[a-f0-9]{64}$/);
		expect(getIdentity("till", storage)).toEqual(till);
		expect(getIdentity("kiosk", storage).terminalId).not.toBe(till.terminalId);
	});

	test("kind follows the mode, and is remembered on the login page", () => {
		const storage = memoryStorage();
		expect(currentKind({ pinMode: { selfCheckout: true }, pathname: "/self-checkout", storage })).toBe("kiosk");
		expect(currentKind({ pinMode: null, pathname: "/login", storage })).toBe("kiosk");
		expect(currentKind({ pinMode: { selfCheckout: false }, pathname: "/pos", storage })).toBe("till");
		expect(currentKind({ pinMode: null, pathname: "/login", storage: memoryStorage() })).toBe("till");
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

test("busy flag", () => {
	setTerminalBusy(true);
	expect(isTerminalBusy()).toBe(true);
	setTerminalBusy(false);
	expect(isTerminalBusy()).toBe(false);
});
