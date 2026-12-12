/**
 * The till's answers to a dropped connection. What is pinned here, in order of how much money it
 * protects:
 *   1. a leg that can't be recorded is NEVER dropped: it waits (same legId every time), and if the
 *      foreground wait runs out it stays in the outbox for the background flusher;
 *   2. an execution that never ran is a retry, not a refusal;
 *   3. a refused queued leg goes to "needs attention", never silently away;
 *   4. offline means no NEW sale starts; the reader reconnects by itself.
 */
import { recordPaymentWithRetry, RecordPaymentUnknownError, describeUnknownPaymentFailure } from "./splitPayment";
import { listPending, listNeedsAttention, addPending, markInFlight, clearInFlight } from "./paymentOutbox";
import { flushOutbox } from "./outboxFlusher";
import { isOffline, recordProbe, resetConnectivityForTests, subscribeConnectivity } from "./connectivity";
import { createReaderReconnector } from "./readerReconnect";
import createCheckout from "./checkout";

const ok = (body) => ({ status: "completed", responseStatusCode: 200, responseBody: JSON.stringify(body) });
const stalled = { status: "failed", responseStatusCode: 0, responseBody: "" };

beforeEach(() => {
	window.localStorage.clear();
	resetConnectivityForTests(true);
});

function fakeClock() {
	let t = 0;
	return { now: () => t, wait: async (ms) => { t += ms; } };
}

describe("recordPaymentWithRetry (durable mode)", () => {
	test("rides out an outage with the SAME legId and clears the outbox when saved", async () => {
		const sent = [];
		const createExecution = jest.fn(async ({ body }) => {
			sent.push(JSON.parse(body).legId);
			if (sent.length < 4) throw new Error("Network request failed");
			return ok({ ok: true, remaining: 0 });
		});
		const clock = fakeClock();
		const onWaiting = jest.fn();
		const result = await recordPaymentWithRetry(
			{ functions: { createExecution }, transactionId: "t1", method: "stripe", amount: 1500, paymentIntentId: "pi_1" },
			{ onWaiting, ...clock },
		);
		expect(result.ok).toBe(true);
		expect(new Set(sent).size).toBe(1); // one idempotency key for every attempt
		expect(onWaiting).toHaveBeenCalledTimes(3);
		expect(listPending()).toEqual([]);
	});

	test("while it waits, the leg is in the outbox and marked in flight", async () => {
		let seen = null;
		const createExecution = jest.fn(async () => {
			seen = listPending();
			throw new Error("offline");
		});
		const clock = fakeClock();
		await expect(
			recordPaymentWithRetry({ functions: { createExecution }, transactionId: "t2", method: "cash", amount: 800 }, { maxWaitMs: 5000, ...clock }),
		).rejects.toBeInstanceOf(RecordPaymentUnknownError);
		expect(seen).toHaveLength(1);
		expect(seen[0]).toMatchObject({ transactionId: "t2", method: "cash", amount: 800 });
	});

	test("when the wait runs out the leg STAYS queued and staff are told it will save itself", async () => {
		const createExecution = jest.fn(async () => {
			throw new Error("offline");
		});
		const clock = fakeClock();
		let err;
		try {
			await recordPaymentWithRetry(
				{ functions: { createExecution }, transactionId: "t3", method: "stripe", amount: 1200, paymentIntentId: "pi_3" },
				{ maxWaitMs: 10000, ...clock },
			);
		} catch (e) {
			err = e;
		}
		expect(err.queued).toBe(true);
		expect(listPending()).toHaveLength(1);
		const msg = describeUnknownPaymentFailure(err);
		expect(msg).toMatch(/Do NOT charge this card again/);
		expect(msg).toMatch(/save automatically/);
	});

	test("an execution that never ran is retried, not reported as a refusal", async () => {
		const createExecution = jest.fn().mockResolvedValueOnce(stalled).mockResolvedValueOnce(ok({ ok: true, remaining: 0 }));
		const clock = fakeClock();
		const result = await recordPaymentWithRetry({ functions: { createExecution }, transactionId: "t4", method: "stripe", amount: 500 }, clock);
		expect(result.ok).toBe(true);
		expect(createExecution).toHaveBeenCalledTimes(2);
	});

	test("a clean refusal is returned at once and not left queued", async () => {
		const createExecution = jest.fn().mockResolvedValue(ok({ ok: false, error: "leg exceeds remaining balance" }));
		const result = await recordPaymentWithRetry({ functions: { createExecution }, transactionId: "t5", method: "cash", amount: 99999 }, fakeClock());
		expect(result).toEqual({ ok: false, error: "leg exceeds remaining balance" });
		expect(createExecution).toHaveBeenCalledTimes(1);
		expect(listPending()).toEqual([]);
	});

	test("bounded mode (explicit attempts) keeps the old behaviour and never touches the outbox", async () => {
		const createExecution = jest.fn(async () => {
			throw new Error("offline");
		});
		await expect(
			recordPaymentWithRetry({ functions: { createExecution }, transactionId: "t6", method: "cash", amount: 1 }, { attempts: 2, delayMs: 1 }),
		).rejects.toMatchObject({ queued: false });
		expect(createExecution).toHaveBeenCalledTimes(2);
		expect(listPending()).toEqual([]);
	});
});

describe("outbox flusher", () => {
	const leg = (id, extra = {}) => ({ legId: id, transactionId: `tx_${id}`, method: "stripe", amount: 1000, paymentIntentId: `pi_${id}`, ...extra });

	test("saves what it can and stops at the first transport failure", async () => {
		addPending(leg("a"));
		addPending(leg("b"));
		addPending(leg("c"));
		const send = jest
			.fn()
			.mockResolvedValueOnce({ ok: true })
			.mockRejectedValueOnce(new Error("offline"));
		const out = await flushOutbox({ functions: {}, send });
		expect(out).toEqual({ saved: 1, refused: 0, stillPending: 2 });
		expect(listPending().map((l) => l.legId)).toEqual(["b", "c"]);
		expect(send).toHaveBeenCalledWith(expect.objectContaining({ legId: "a", paymentIntentId: "pi_a" }));
	});

	test("a refused queued leg moves to needs-attention instead of vanishing", async () => {
		addPending(leg("r"));
		const out = await flushOutbox({ functions: {}, send: jest.fn().mockResolvedValue({ ok: false, error: "Transaction not found" }) });
		expect(out.refused).toBe(1);
		expect(listPending()).toEqual([]);
		expect(listNeedsAttention()[0]).toMatchObject({ legId: "r", error: "Transaction not found" });
	});

	test("leaves a leg the register is still retrying alone", async () => {
		addPending(leg("busy"));
		markInFlight("busy");
		const send = jest.fn();
		await flushOutbox({ functions: {}, send });
		expect(send).not.toHaveBeenCalled();
		clearInFlight("busy");
	});
});

describe("connectivity", () => {
	test("one failed probe is not an outage; two are; one success ends it", () => {
		const changes = [];
		subscribeConnectivity((up) => changes.push(up));
		recordProbe(false);
		expect(isOffline()).toBe(false);
		recordProbe(false);
		expect(isOffline()).toBe(true);
		recordProbe(true);
		expect(isOffline()).toBe(false);
		expect(changes).toEqual([false, true]);
	});

	test("checkout refuses to START a sale while offline, before creating anything", async () => {
		recordProbe(false);
		recordProbe(false);
		const deps = {
			databases: { createDocument: jest.fn() },
			setCheckoutError: jest.fn(),
			setTransactionInProgress: jest.fn(),
			getPaymentMethod: () => "stripe",
			handleCardPayment: jest.fn(),
		};
		await createCheckout(deps)();
		expect(deps.databases.createDocument).not.toHaveBeenCalled();
		expect(deps.handleCardPayment).not.toHaveBeenCalled();
		expect(deps.setTransactionInProgress).not.toHaveBeenCalled();
		expect(deps.setCheckoutError).toHaveBeenCalledWith(expect.stringMatching(/offline/i));
	});
});

describe("reader reconnect", () => {
	const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
	function manualTimers() {
		const queue = [];
		return {
			setTimer: (fn, ms) => {
				const t = { fn, ms };
				queue.push(t);
				return t;
			},
			clearTimer: (t) => {
				const i = queue.indexOf(t);
				if (i >= 0) queue.splice(i, 1);
			},
			runNext: async () => {
				const t = queue.shift();
				if (t) await t.fn();
				return t;
			},
			queue,
		};
	}

	test("keeps trying with backoff and stops once connected", async () => {
		const timers = manualTimers();
		const attempt = jest.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
		const r = createReaderReconnector({ attempt, delays: [10, 20, 40], ...timers });
		r.start();
		await settle();
		expect(attempt).toHaveBeenCalledTimes(1);
		await timers.runNext();
		await settle();
		await timers.runNext();
		await settle();
		expect(attempt).toHaveBeenCalledTimes(3);
		expect(r.isRunning()).toBe(false);
		expect(timers.queue).toHaveLength(0);
	});

	test("doesn't dial out while offline, and tries the moment the connection is back", async () => {
		const timers = manualTimers();
		let offline = true;
		let listener = null;
		const attempt = jest.fn().mockResolvedValue(true);
		const r = createReaderReconnector({
			attempt,
			isOffline: () => offline,
			subscribe: (fn) => {
				listener = fn;
				return () => {};
			},
			...timers,
		});
		r.start();
		await settle();
		expect(attempt).not.toHaveBeenCalled();
		offline = false;
		listener(true);
		await settle();
		expect(attempt).toHaveBeenCalledTimes(1);
		expect(r.isRunning()).toBe(false);
	});
});
