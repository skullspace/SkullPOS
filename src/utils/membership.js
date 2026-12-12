/**
 * membership.js - Kiosk membership dues on the Stripe membership product.
 *
 * Two ways to pay, both at the Regular or Student price from Stripe (lookup keys
 * membership_regular_monthly / membership_student_monthly, fetched by Membership-Kiosk):
 *   - Monthly: the card is saved on the reader (a card_present SetupIntent) and Membership-Kiosk
 *     starts a Stripe subscription with it. Stripe charges the first month at once and then
 *     monthly; the member manages or cancels it in the Stripe customer portal.
 *   - One-time: 1, 3, 6 or 12 months paid now through the normal kiosk card payment
 *     (channel "membership"), no renewal.
 */
import { isTestEnvironment } from "./environment";

export const MEMBERSHIP_FUNCTION_ID = "membership-kiosk";

/** Prices used only until Membership-Kiosk answers (and shown if it can't be reached). */
export const FALLBACK_TIERS = [
	{ tier: "regular", label: "Regular", amount: 4000, currency: "cad" },
	{ tier: "student", label: "Student", amount: 2000, currency: "cad" },
];
export const ONE_TIME_MONTHS = [1, 3, 6, 12];

export class MembershipError extends Error {
	constructor(message, { userError = false } = {}) {
		super(message);
		this.userError = userError;
	}
}

export async function callMembership(functions, action, params = {}) {
	let data = {};
	try {
		const response = await functions.createExecution({
			functionId: MEMBERSHIP_FUNCTION_ID,
			body: JSON.stringify({ action, test: isTestEnvironment ? "test" : "", ...params }),
		});
		data = JSON.parse(response.responseBody || "{}");
	} catch (err) {
		throw new MembershipError("Couldn't reach the membership service. Nothing was charged.");
	}
	if (data.error) throw new MembershipError(data.error, { userError: !!data.userError });
	return data;
}

/** Total for a one-time payment of `months` at a tier's monthly price, in cents. */
export function oneTimeTotal(tier, months) {
	const m = ONE_TIME_MONTHS.includes(months) ? months : 1;
	return (tier?.amount || 0) * m;
}

/** The single cart line a one-time dues payment records, e.g. "Membership Dues - Student x 3 months". */
export function oneTimeCartLine(tier, months) {
	const label = tier?.label || "Regular";
	return {
		name: `Membership Dues - ${label}${months > 1 ? ` x ${months} months` : " (1 month)"}`,
		quantity: 1,
		price: oneTimeTotal(tier, months),
	};
}

/** "January 12, 2027" for the next monthly charge. */
export function formatChargeDate(iso) {
	if (!iso) return "";
	const d = new Date(iso);
	if (Number.isNaN(d.getTime())) return "";
	return d.toLocaleDateString("en-CA", { month: "long", day: "numeric", year: "numeric" });
}

/** A reader/terminal error as one sentence for the kiosk screen. */
export function describeSaveCardError(err) {
	if (/Nothing was charged/.test(err?.message || "")) return err.message;
	const code = err?.code || err?.decline_code || "";
	if (/cancel/i.test(code) || /cancel/i.test(err?.message || "")) return "Card entry was cancelled. Nothing was charged.";
	if (/interac/i.test(err?.message || "")) {
		return "Debit (Interac) cards can't be saved for monthly billing. Use a credit card, or choose a one-time payment.";
	}
	return `${err?.message || "That card couldn't be saved."} Nothing was charged.`;
}
