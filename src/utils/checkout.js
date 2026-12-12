import { recordPayment, describeCleanLegFailure } from "./splitPayment";
import { planGiftcardLeg } from "./giftcard";
import { isTestEnvironment } from "./environment";
import { isOffline } from "./connectivity";

const test = isTestEnvironment;

export default function createCheckout(deps) {
	const {
		databases,
		config,
		functions,
		uniqueId,
		getCart,
		getTotal,
		getDiscount,
		getCreatedBy,
		getBartenderId,
		getChannel,
		getMemberName,
		getMemberEmail,
		getPaymentMethod,
		getGiftcard,
		setGiftcard,
		setGiftcardUsage,
		clearCart,
		setCheckoutSuccess,
		setPaymentMethod,
		transactionIdRef,
		setTransactionInProgress,
		setCheckoutError,
		setCashModalOpen,
		setChangeDue,
		handleCardPayment,
		onSplitStarted,
	} = deps;

	return async function checkout() {
		// Change due belongs to the sale being rung, and only the cash path ever sets it.
		// It used to be cleared in exactly one place -- the SuccessModal's Close button --
		// so dismissing that modal by tapping the backdrop (or pressing Escape) left the
		// number set, and the NEXT sale's success modal showed "Change Due: $5.00" over a
		// card payment nobody tendered cash for (P2-25). Clearing it here, at the start of
		// every sale, is the one point every payment method passes through: cash, card,
		// giftcard and split all create their transaction from here.
		setChangeDue && setChangeDue(0);

		// Offline: refuse to START a sale, before anything is created or charged. Every step of a
		// sale needs the server (creating the pending transaction, minting the card intent,
		// recording the leg), so starting one now only produces a half-made sale - or, worse, a
		// card charged on the reader that can't be recorded. The banner says why; nothing here
		// touches a sale already in progress. (isOffline only flips after the browser says so or
		// two failed probes in a row, so a slow request never blocks a working till.)
		if (isOffline()) {
			setCheckoutError &&
				setCheckoutError("This till is offline, so new sales are paused. It will reconnect automatically -- try again in a moment.");
			return;
		}

		setTransactionInProgress && setTransactionInProgress(true);

		if (!getPaymentMethod) {
			setCheckoutError && setCheckoutError("Please select a payment method");
			return;
		}

		const paymentMethod = getPaymentMethod();

		// Note: no itemsRel here -- that relationship is bound to the retired
		// Items_old collection at the schema level and would mismatch pos_items
		// IDs. The `cart` snapshot below already carries full item data.
		const transaction = {
			cart: JSON.stringify(getCart ? getCart() : []),
			payment_due: parseInt(getTotal ? getTotal() : 0),
			payment_method: paymentMethod,
			tip: 0,
			discount: parseInt(getDiscount ? getDiscount() : 0),
			status: "pending",
			testing: test,
			total: getTotal ? getTotal() : 0,
			CreatedBy: getCreatedBy ? getCreatedBy() : null,
			// Set only when the current session is a bartender's own event-scoped pin (see
			// Verify-Pin) -- lets Bartender-Sales scope "my sales" to exactly this bartender.
			bartenderId: getBartenderId ? getBartenderId() : null,
			// "pos" (regular staff register) or "self_checkout" (customer
			// kiosk) -- defaults to "pos" so every existing caller of this
			// factory needs no changes. Lets Sales-Report compare the two, and
			// lets Transaction-RecordPayment refuse a non-card leg on a
			// self-checkout sale server-side.
			channel: getChannel ? getChannel() : "pos",
			// Only set for a membership-dues payment (see selfCheckout.js) --
			// null for every other sale. Read by Transaction-RecordPayment to
			// address the automatic finance notification.
			member_name: getMemberName ? getMemberName() : null,
			member_email: getMemberEmail ? getMemberEmail() : null,
		};

		try {
			const document = await databases.createDocument(
				config.databases.bar.id,
				config.databases.bar.collections.transactions,
				uniqueId(),
				transaction,
			);

			if (transactionIdRef) transactionIdRef.current = document.$id;

			if (paymentMethod === "cash") {
				setTransactionInProgress && setTransactionInProgress(false);
				setCashModalOpen && setCashModalOpen(true);
				return;
			}

			if (paymentMethod === "split") {
				// Hand off to SplitPaymentPanel -- it drives the rest via
				// recordPayment, one leg at a time, until payment_due hits 0.
				setTransactionInProgress && setTransactionInProgress(false);
				onSplitStarted && onSplitStarted(document.$id, transaction.total);
				return;
			}

			if (paymentMethod === "giftcard") {
				// apply as much of the giftcard's balance as covers the total
				// (may be full or partial) -- the actual current balance is
				// re-checked server-side, not whatever this client last cached.
				const gift = getGiftcard ? getGiftcard() : null;
				if (!gift) {
					setCheckoutError && setCheckoutError("No giftcard loaded");
					setTransactionInProgress && setTransactionInProgress(false);
					return;
				}

				// Not min(balance, total): a remainder of 1-50c is not chargeable on the reader
				// and used to wedge the sale after the card had already been debited (P2-24).
				// planGiftcardLeg caps the leg so the card remainder clears Stripe's floor, or
				// refuses up front -- before any debit -- when no chargeable split exists.
				const plan = planGiftcardLeg({
					total: parseInt(getTotal ? getTotal() : 0),
					balance: gift.balance,
				});
				if (!plan.ok) {
					setCheckoutError && setCheckoutError(plan.error);
					setTransactionInProgress && setTransactionInProgress(false);
					return;
				}
				const applyAmount = plan.applyAmount;

				let applyResult;
				try {
					applyResult = await recordPayment({
						functions,
						transactionId: document.$id,
						method: "giftcard",
						amount: applyAmount,
						giftcardId: gift.$id,
					});
					// describeCleanLegFailure, not the bare server string: the one failure that
					// happens AFTER Transaction-RecordPayment has already debited the card
					// reads like nothing happened, and staff re-apply it.
					if (!applyResult.ok) {
						throw new Error(
							describeCleanLegFailure({
								method: "giftcard",
								amount: applyAmount,
								error: applyResult.error || "Failed to apply giftcard",
							}),
						);
					}
				} catch (err) {
					console.error("Error applying giftcard:", err);
					setCheckoutError && setCheckoutError(err.message || "Failed to apply giftcard");
					setTransactionInProgress && setTransactionInProgress(false);
					return;
				}

				// update local usage state so UI can reflect partial/full
				setGiftcardUsage && setGiftcardUsage({ applied: applyAmount, remaining: applyResult.remaining });

				if (applyResult.remaining <= 0) {
					// fully paid by giftcard — transaction already recorded as
					// complete and the giftcard already decremented, server-side.
					setGiftcard && setGiftcard(null);
					setGiftcardUsage && setGiftcardUsage(null);
					setTransactionInProgress && setTransactionInProgress(false);
					clearCart && clearCart();
					setCheckoutSuccess && setCheckoutSuccess(true);
					setPaymentMethod && setPaymentMethod("stripe");
					return;
				}

				// partial: charge the remaining amount via card
				if (handleCardPayment) {
					try {
						// pass the remaining amount (in cents) to the card handler
						let res = await handleCardPayment(document.$id, false, applyResult.remaining);

						if (!res) {
							setTransactionInProgress && setTransactionInProgress(false);
							return;
						}

						// transaction succeeded — remove giftcard from UI now
						setGiftcard && setGiftcard(null);
						setGiftcardUsage && setGiftcardUsage(null);
						return;
					} catch (err) {
						// handleCardPayment catches its own errors internally and reports them
						// via setCheckoutError, so in practice this should never throw. This is
						// only a backstop for something throwing before it reaches its own
						// try/catch (e.g. a bug in a getter passed in as a dep) -- without it,
						// the cashier would be left staring at a screen with no error message
						// and no way to know the giftcard portion was already applied.
						console.error("Unexpected error charging card after partial giftcard payment:", err);
						setCheckoutError && setCheckoutError(err.message || "Card payment failed unexpectedly");
						setTransactionInProgress && setTransactionInProgress(false);
						return;
					}
				}
			}

			if (paymentMethod === "stripe") {
				handleCardPayment && handleCardPayment(document.$id);
				return;
			}

			// fallback: clear in-progress state
			setTransactionInProgress && setTransactionInProgress(false);
		} catch (err) {
			console.error("Error creating transaction:", err);
			setCheckoutError && setCheckoutError("Failed to create transaction");
			setTransactionInProgress && setTransactionInProgress(false);
			throw err;
		}
	};
}
