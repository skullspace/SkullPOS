import { describeSaveCardError, formatChargeDate, oneTimeCartLine, oneTimeTotal } from "./membership";

const regular = { tier: "regular", label: "Regular", amount: 4000 };
const student = { tier: "student", label: "Student", amount: 2000 };

describe("membership helpers", () => {
	test("one-time totals are the monthly price times whole months", () => {
		expect(oneTimeTotal(regular, 1)).toBe(4000);
		expect(oneTimeTotal(student, 6)).toBe(12000);
		expect(oneTimeTotal(regular, 12)).toBe(48000);
		// anything but 1/3/6/12 falls back to one month
		expect(oneTimeTotal(regular, 5)).toBe(4000);
	});

	test("cart line names the tier and months", () => {
		expect(oneTimeCartLine(student, 3)).toEqual({ name: "Membership Dues - Student x 3 months", quantity: 1, price: 6000 });
		expect(oneTimeCartLine(regular, 1).name).toBe("Membership Dues - Regular (1 month)");
	});

	test("charge date", () => {
		expect(formatChargeDate("2027-01-12T18:00:00.000Z")).toMatch(/January 1[12], 2027/);
		expect(formatChargeDate(null)).toBe("");
	});

	test("save-card errors always say nothing was charged", () => {
		expect(describeSaveCardError({ code: "canceled" })).toBe("Card entry was cancelled. Nothing was charged.");
		expect(describeSaveCardError({ message: "Interac cards are not supported" })).toMatch(/credit card/);
		expect(describeSaveCardError({ message: "Card read failed" })).toBe("Card read failed Nothing was charged.");
		expect(describeSaveCardError(new Error("No card was presented in time. Nothing was charged."))).toBe(
			"No card was presented in time. Nothing was charged.",
		);
	});
});
