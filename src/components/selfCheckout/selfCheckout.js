/* eslint-disable react-hooks/exhaustive-deps */
/**
 * selfCheckout.js - Customer-facing self-checkout kiosk screen.
 *
 * Deliberately does NOT import components/pos/pos.js, cart.js,
 * salesReport.js, or transactionsView.js -- there is no code path here by
 * which refunds, transaction history, or reporting could ever be reached,
 * not just a hidden one. Payment is card-only (single card, no cash/
 * gift card/split), items add by tapping the grid or scanning a barcode,
 * and alcohol/age-restricted items never appear (see
 * selfCheckoutCategory.js). components/pos/cartItem.js IS reused directly
 * (unlike the above) -- it's a pure cart-line presentational component
 * with no refund/reporting logic of its own, so reusing it here just
 * keeps the cart line's look and +/- behavior identical to the staff
 * register's, not a back door into anything restricted.
 */
import React, { useEffect, useMemo, useRef, useState } from "react";
import {
	Box,
	Button,
	CircularProgress,
	FormControl,
	IconButton,
	InputLabel,
	MenuItem,
	Select,
	TextField,
	Typography,
} from "@mui/material";
import DeleteIcon from "@mui/icons-material/Delete";
import { useAppwrite } from "../../utils/api";
import { useStripe } from "../../utils/stripe";
import createCheckout from "../../utils/checkout";
import createHandleCardPayment from "../../utils/handleCardPayment";
import { setTerminalBusy } from "../../utils/terminal";
import createProcessBarcode from "../../utils/barcode";
import { addItemToCart as addItemToCartUtil, removeItemFromCart as removeItemFromCartUtil } from "../../utils/cartUtils";
import { verifyPin } from "../../utils/pin";
import { emailReceipt } from "../../utils/receipt";
import { formatCAD } from "../../utils/format";
import { isTestEnvironment } from "../../utils/environment";
import SelfCheckoutCategory from "./selfCheckoutCategory";
import CartItem from "../pos/cartItem";

// After this long with no tap/scan, an abandoned cart is cleared so the
// next customer doesn't inherit a stranger's half-built order.
const IDLE_RESET_MS = 90 * 1000;
// After this long with no card presented, give up on the terminal wait
// rather than leaving a customer stuck at a frozen screen forever.
const PAYMENT_TIMEOUT_MS = 60 * 1000;
const TERMINAL_STORAGE_KEY = "skullpos_kiosk_terminal_id";
// Fixed monthly dues -- not config-driven for this pass (see Transaction-
// RecordPayment, which automatically emails finance when a channel:
// "membership" transaction completes).
const MEMBERSHIP_DUES_CENTS = 4000;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const SelfCheckout = () => {
	const { databases, config, categories, items, refreshCategories, refreshItems, uniqueId, functions, logout, pinMode } =
		useAppwrite();

	const {
		terminals,
		selectedTerminal,
		setSelectedTerminal,
		chargeCard,
		terminalReady,
		terminal,
		initializeTerminal,
		stopTransactionInProgress,
		transactionInProgress,
		setTransactionInProgress,
	} = useStripe();

	const [cart, setCart] = useState([]);
	const [checkoutSuccess, setCheckoutSuccess] = useState(false);

	// A customer mid-checkout keeps a remote sign-in/out from the admin app waiting (utils/terminal.js).
	useEffect(() => {
		setTerminalBusy(cart.length > 0 || !!transactionInProgress);
	}, [cart.length, transactionInProgress]);
	useEffect(() => () => setTerminalBusy(false), []);
	const [checkoutError, setCheckoutError] = useState("");
	const [cardChargeUnconfirmed, setCardChargeUnconfirmed] = useState(false);
	const [staffPin, setStaffPin] = useState("");
	const [staffPinError, setStaffPinError] = useState("");
	const [staffPinChecking, setStaffPinChecking] = useState(false);
	const [receiptEmail, setReceiptEmail] = useState("");
	// "idle" | "sending" | "sent" | "error"
	const [receiptStatus, setReceiptStatus] = useState("idle");
	const transactionId = useRef(null);

	// Membership dues payment -- a standalone flow alongside the regular
	// shop checkout, sharing the transactionInProgress/checkoutSuccess/
	// checkoutError states above (so the processing/stuck/declined screens
	// already handle it) but with its own info-collection steps.
	// null | "info" | "confirm"
	const [membershipStep, setMembershipStep] = useState(null);
	const [memberName, setMemberName] = useState("");
	const [memberEmail, setMemberEmail] = useState("");
	const lastPurchaseWasMembership = useRef(false);

	const total = useMemo(() => cart.reduce((acc, item) => acc + item.price * item.quantity, 0), [cart]);

	// Mirrors the reader's on-screen order summary from pos.js -- self-
	// checkout customers have no cashier and no receipt in hand until the
	// end, so seeing the cart building up on the reader itself is the only
	// running confirmation they get of what they're about to pay for.
	useEffect(() => {
		if (!terminal || !terminalReady) return;

		let display;
		if (membershipStep === "confirm") {
			display = {
				cart: {
					line_items: [{ description: "Membership Dues", quantity: 1, amount: MEMBERSHIP_DUES_CENTS }],
					total: MEMBERSHIP_DUES_CENTS,
					currency: "cad",
				},
				type: "cart",
			};
		} else if (cart.length > 0) {
			display = {
				cart: {
					line_items: cart.map((item) => ({
						description: item.name + "\n\t\t(" + formatCAD(item.price) + "/ea)",
						quantity: item.quantity,
						amount: parseInt(item.price) * item.quantity,
					})),
					total: parseInt(total),
					currency: "cad",
				},
				type: "cart",
			};
		}

		if (!display) {
			terminal.clearReaderDisplay();
			return;
		}

		terminal
			.setReaderDisplay(display)
			.then((res) => {
				if (res && res.error) initializeTerminal();
			})
			.catch(() => initializeTerminal());
	}, [cart, total, membershipStep, terminal, terminalReady, initializeTerminal]);

	function addItemToCart(itemId) {
		setCart((prev) => addItemToCartUtil(prev, items, itemId));
	}

	function removeItemFromCart(itemId, all = false) {
		setCart((prev) => removeItemFromCartUtil(prev, itemId, all));
	}

	function clearCart() {
		setCart([]);
	}

	const handleCardPayment = useMemo(
		() =>
			createHandleCardPayment({
				// A hard timeout on the terminal wait -- an unattended kiosk has
				// no cashier to notice a frozen "please tap your card" screen and
				// cancel it by hand, so give up on our own after PAYMENT_TIMEOUT_MS
				// and release the reader's collect-payment wait.
				//
				// EVERY argument handleCardPayment passes must be forwarded. This
				// wrapper used to take only (amount, retrying), silently dropping
				// the transactionId -- and since Stripe-CreatePaymentIntent now
				// REQUIRES it (stripe.js getChargeID throws without one), the
				// kiosk threw before minting an intent and took no payment at all.
				chargeCard: (amount, retrying, chargeTransactionId) =>
					Promise.race([
						chargeCard(amount, retrying, chargeTransactionId),
						new Promise((_, reject) =>
							setTimeout(() => {
								stopTransactionInProgress();
								reject(new Error("Payment timed out -- no card was presented in time."));
							}, PAYMENT_TIMEOUT_MS),
						),
					]),
				terminal,
				functions,
				setStripeAlert: () => {},
				setTransactionInProgress,
				setCheckoutError,
				setCheckoutSuccess,
				setCardChargeUnconfirmed,
				clearCart,
				setPaymentMethod: () => {},
				formatCAD,
				getTotal: () => total,
				getCart: () => cart,
			}),
		[chargeCard, terminal, functions, setTransactionInProgress, total, cart],
	);

	const checkout = useMemo(
		() =>
			createCheckout({
				databases,
				config,
				functions,
				uniqueId,
				getCreatedBy: () => pinMode?.label || "Self-Checkout",
				getChannel: () => "self_checkout",
				getCart: () => cart,
				getTotal: () => total,
				getDiscount: () => 0,
				getPaymentMethod: () => "stripe",
				transactionIdRef: transactionId,
				setTransactionInProgress,
				setCheckoutError,
				handleCardPayment,
				clearCart,
				setCheckoutSuccess,
				setPaymentMethod: () => {},
			}),
		[databases, config, functions, uniqueId, pinMode, cart, total, setTransactionInProgress, handleCardPayment],
	);

	// Membership dues payment -- a second, independent instance of the same
	// two factories (not the shop's), since the amount/cart/success-cleanup
	// are entirely different: a fixed $40 "item" instead of whatever's in
	// the shop cart, and "success cleanup" means resetting the membership
	// form, not the shop cart.
	const membershipHandleCardPayment = useMemo(
		() =>
			createHandleCardPayment({
				// Same three-argument forwarding as the shop flow above -- membership
				// dues are card-only too, so a dropped transactionId means the dues
				// payment throws before any intent exists.
				chargeCard: (amount, retrying, chargeTransactionId) =>
					Promise.race([
						chargeCard(amount, retrying, chargeTransactionId),
						new Promise((_, reject) =>
							setTimeout(() => {
								stopTransactionInProgress();
								reject(new Error("Payment timed out -- no card was presented in time."));
							}, PAYMENT_TIMEOUT_MS),
						),
					]),
				terminal,
				functions,
				setStripeAlert: () => {},
				setTransactionInProgress,
				setCheckoutError,
				setCheckoutSuccess,
				setCardChargeUnconfirmed,
				clearCart: () => {
					setMemberName("");
					setMemberEmail("");
					setMembershipStep(null);
				},
				setPaymentMethod: () => {},
				formatCAD,
				getTotal: () => MEMBERSHIP_DUES_CENTS,
				getCart: () => [{ name: "Membership Dues", quantity: 1, price: MEMBERSHIP_DUES_CENTS }],
			}),
		[chargeCard, terminal, functions, setTransactionInProgress],
	);

	const membershipCheckout = useMemo(
		() =>
			createCheckout({
				databases,
				config,
				functions,
				uniqueId,
				getCreatedBy: () => pinMode?.label || "Self-Checkout",
				getChannel: () => "membership",
				getMemberName: () => memberName,
				getMemberEmail: () => memberEmail,
				getCart: () => [{ name: "Membership Dues", quantity: 1, price: MEMBERSHIP_DUES_CENTS }],
				getTotal: () => MEMBERSHIP_DUES_CENTS,
				getDiscount: () => 0,
				getPaymentMethod: () => "stripe",
				transactionIdRef: transactionId,
				setTransactionInProgress,
				setCheckoutError,
				handleCardPayment: membershipHandleCardPayment,
				clearCart: () => {},
				setCheckoutSuccess,
				setPaymentMethod: () => {},
			}),
		[
			databases,
			config,
			functions,
			uniqueId,
			pinMode,
			memberName,
			memberEmail,
			setTransactionInProgress,
			membershipHandleCardPayment,
		],
	);

	function payMembershipDues() {
		lastPurchaseWasMembership.current = true;
		setReceiptEmail(memberEmail);
		setReceiptStatus("idle");
		membershipCheckout();
	}

	// Barcode scanner keyboard capture -- same HID-keyboard-emulation
	// handling the staff POS terminal uses (see components/pos/pos.js).
	const barcodeBuffer = useRef("");
	const barcodeTimer = useRef(null);

	const [scanMessage, setScanMessage] = useState("");

	const processBarcode = useMemo(
		() =>
			createProcessBarcode({
				getItems: () => items,
				addItemToCart,
				setStripeAlert: () => {},
				// No gift cards at self-checkout -- a scanned gift card code
				// shows a plain rejection instead of running a real lookup.
				handleGiftcard: () => setScanMessage("Gift cards aren't accepted here -- please see a cashier."),
				autoAddOnScan: true,
			}),
		[items],
	);

	useEffect(() => {
		if (!scanMessage) return;
		const t = setTimeout(() => setScanMessage(""), 3000);
		return () => clearTimeout(t);
	}, [scanMessage]);

	useEffect(() => {
		function onKeyDown(e) {
			if (e.key === "Enter") {
				e.preventDefault();
				const barcode = barcodeBuffer.current;
				barcodeBuffer.current = "";
				if (barcode) processBarcode(barcode);
				return;
			}
			if (e.key.length === 1) {
				barcodeBuffer.current += e.key;
				clearTimeout(barcodeTimer.current);
				barcodeTimer.current = setTimeout(() => {
					const barcode = barcodeBuffer.current;
					barcodeBuffer.current = "";
					if (barcode) processBarcode(barcode);
				}, 200);
			}
		}
		window.addEventListener("keydown", onKeyDown);
		return () => {
			window.removeEventListener("keydown", onKeyDown);
			clearTimeout(barcodeTimer.current);
		};
	}, [processBarcode]);

	useEffect(() => {
		refreshCategories();
		refreshItems();
	}, []);

	// Terminal reader selection has no hamburger-menu equivalent here --
	// fold it into a one-time device-setup step and persist the choice so
	// the kiosk reconnects to the same physical reader automatically after
	// a restart, unlike the staff session's per-reload reselection.
	useEffect(() => {
		if (selectedTerminal || terminals.length === 0) return;
		const saved = localStorage.getItem(TERMINAL_STORAGE_KEY);
		const match = saved && terminals.find((r) => r.id === saved);
		if (match) {
			setSelectedTerminal(match);
		}
	}, [terminals, selectedTerminal]);

	// setSelectedTerminal (shared with the staff POS view via useStripe)
	// must hold the actual reader object connectReader() expects -- not
	// just its id -- so this looks the full object up by id rather than
	// storing the id directly. Only the id itself is what's safe/useful to
	// persist in localStorage for the kiosk's auto-reconnect above.
	function selectTerminal(id) {
		const match = terminals.find((r) => r.id === id);
		if (!match) return;
		localStorage.setItem(TERMINAL_STORAGE_KEY, id);
		setSelectedTerminal(match);
	}

	// Idle-reset: an unattended kiosk has no cashier to notice an abandoned
	// cart or a customer who walked away after paying -- clear it after a
	// stretch of no activity so the next customer starts clean.
	const lastActivityRef = useRef(Date.now());
	useEffect(() => {
		function markActive() {
			lastActivityRef.current = Date.now();
		}
		window.addEventListener("pointerdown", markActive);
		window.addEventListener("keydown", markActive);
		return () => {
			window.removeEventListener("pointerdown", markActive);
			window.removeEventListener("keydown", markActive);
		};
	}, []);

	useEffect(() => {
		lastActivityRef.current = Date.now();
	}, [cart.length, checkoutSuccess, membershipStep]);

	useEffect(() => {
		const interval = setInterval(() => {
			const idleMs = Date.now() - lastActivityRef.current;
			if (idleMs < IDLE_RESET_MS) return;

			if (checkoutSuccess) {
				// Customer walked away without tapping "New Order"/"Done" --
				// return to idle for the next person.
				startNewOrder();
			} else if (membershipStep) {
				// Abandoned mid-membership-signup -- same idea as an abandoned
				// cart below.
				setMembershipStep(null);
				setMemberName("");
				setMemberEmail("");
			} else if (!transactionInProgress && !cardChargeUnconfirmed && cart.length > 0) {
				clearCart();
				if (checkoutError) setCheckoutError("");
			}
		}, 5000);
		return () => clearInterval(interval);
	}, [checkoutSuccess, transactionInProgress, cardChargeUnconfirmed, cart.length, checkoutError, membershipStep]);

	const cartQuantities = useMemo(() => {
		const m = {};
		cart.forEach((c) => (m[c.$id] = c.quantity));
		return m;
	}, [cart]);

	async function submitStaffPin() {
		setStaffPinChecking(true);
		setStaffPinError("");
		try {
			const result = await verifyPin({ functions, pin: staffPin });
			if (!result.ok) {
				setStaffPinError("Incorrect PIN");
				setStaffPin("");
				return;
			}
			// Any valid PIN (staff or kiosk) can clear a stuck kiosk -- this
			// isn't granting new privileges, just confirming a person who
			// knows the system is present to acknowledge the situation.
			setCardChargeUnconfirmed(false);
			setCheckoutError("");
			clearCart();
			setStaffPin("");
		} catch (err) {
			setStaffPinError("Couldn't verify PIN, try again");
		} finally {
			setStaffPinChecking(false);
		}
	}

	async function sendReceipt() {
		const email = receiptEmail.trim();
		if (!email || !transactionId.current) return;
		setReceiptStatus("sending");
		try {
			await emailReceipt({ functions, transactionId: transactionId.current, email });
			setReceiptStatus("sent");
		} catch (err) {
			setReceiptStatus("error");
		}
	}

	function startNewOrder() {
		setCheckoutSuccess(false);
		clearCart();
		setReceiptEmail("");
		setReceiptStatus("idle");
		lastPurchaseWasMembership.current = false;
		setMembershipStep(null);
		setMemberName("");
		setMemberEmail("");
	}

	// Auto-sends the member their own receipt right after a successful
	// membership payment -- their email was already collected specifically
	// for this, so (unlike the shop flow) there's no need to ask again via
	// a manual button.
	useEffect(() => {
		if (checkoutSuccess && lastPurchaseWasMembership.current && receiptStatus === "idle" && receiptEmail) {
			sendReceipt();
		}
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [checkoutSuccess]);

	// --- Screen states ---------------------------------------------------

	if (!terminalReady) {
		return (
			<Box sx={{ display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", height: "100vh", gap: 3, p: 4 }}>
				<Typography variant="h5">Self-Checkout Setup</Typography>
				<Typography color="text.secondary">Select this kiosk's card reader to continue.</Typography>
				<FormControl sx={{ minWidth: 260 }}>
					<InputLabel id="kiosk-terminal-label">Card Reader</InputLabel>
					<Select
						labelId="kiosk-terminal-label"
						label="Card Reader"
						value={selectedTerminal?.id || ""}
						onChange={(e) => selectTerminal(e.target.value)}
					>
						{terminals.map((r) => (
							<MenuItem key={r.id} value={r.id}>
								{r.label || r.id}
							</MenuItem>
						))}
					</Select>
				</FormControl>
				{terminals.length === 0 && <CircularProgress size={28} />}
				<Button onClick={logout}>Log out of self-checkout</Button>
			</Box>
		);
	}

	if (cardChargeUnconfirmed) {
		return (
			<Box sx={{ display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", height: "100vh", gap: 2, p: 4, textAlign: "center" }}>
				<Typography variant="h4" color="error">
					Payment couldn't be confirmed
				</Typography>
				<Typography color="text.secondary" sx={{ maxWidth: 480 }}>
					Something went wrong finishing your payment. Please don't try
					again here -- email{" "}
					<Box component="a" href="mailto:admin@skullspace.ca" sx={{ color: "inherit" }}>
						admin@skullspace.ca
					</Box>{" "}
					or message <strong>everettb</strong> on Discord and we'll sort it
					out.
				</Typography>
				<Box sx={{ display: "flex", gap: 1, alignItems: "flex-start", mt: 3 }}>
					<TextField
						label="Staff PIN to reset"
						type="password"
						size="small"
						value={staffPin}
						error={!!staffPinError}
						helperText={staffPinError}
						onChange={(e) => setStaffPin(e.target.value)}
						onKeyDown={(e) => e.key === "Enter" && submitStaffPin()}
					/>
					<Button variant="contained" disabled={staffPinChecking || !staffPin} onClick={submitStaffPin}>
						Reset
					</Button>
				</Box>
			</Box>
		);
	}

	if (transactionInProgress) {
		return (
			<Box sx={{ display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", height: "100vh", gap: 2 }}>
				<CircularProgress size={48} />
				<Typography variant="h6">Please tap, insert, or swipe your card...</Typography>
			</Box>
		);
	}

	if (checkoutSuccess && lastPurchaseWasMembership.current) {
		return (
			<Box sx={{ display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", height: "100vh", gap: 2 }}>
				<Typography variant="h4">Thank you!</Typography>
				<Typography color="text.secondary">Your membership dues have been paid.</Typography>
				{receiptStatus === "sent" && <Typography color="success.main">A receipt has been sent to {receiptEmail}.</Typography>}
				{receiptStatus === "sending" && <Typography color="text.secondary">Sending your receipt...</Typography>}
				{receiptStatus === "error" && (
					<Typography color="text.secondary">Payment complete -- we couldn't email a receipt, though.</Typography>
				)}
				<Button variant="contained" size="large" sx={{ mt: 3 }} onClick={startNewOrder}>
					Done
				</Button>
			</Box>
		);
	}

	if (checkoutSuccess) {
		return (
			<Box sx={{ display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", height: "100vh", gap: 2 }}>
				<Typography variant="h4">Thank you!</Typography>
				<Typography color="text.secondary">Please take your card and receipt.</Typography>

				{receiptStatus === "sent" ? (
					<Typography color="success.main">Receipt sent to {receiptEmail}!</Typography>
				) : (
					<Box sx={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 1, mt: 2 }}>
						<Typography variant="body2" color="text.secondary">
							Want an emailed receipt? (optional)
						</Typography>
						<Box sx={{ display: "flex", gap: 1 }}>
							<TextField
								size="small"
								type="email"
								placeholder="you@example.com"
								value={receiptEmail}
								onChange={(e) => {
									setReceiptEmail(e.target.value);
									if (receiptStatus === "error") setReceiptStatus("idle");
								}}
								onKeyDown={(e) => e.key === "Enter" && sendReceipt()}
							/>
							<Button
								variant="outlined"
								disabled={!receiptEmail.trim() || receiptStatus === "sending"}
								onClick={sendReceipt}
							>
								{receiptStatus === "sending" ? "Sending..." : "Email My Receipt"}
							</Button>
						</Box>
						{receiptStatus === "error" && (
							<Typography color="error.main" variant="body2">
								Couldn't send that -- check the address and try again.
							</Typography>
						)}
					</Box>
				)}

				<Button variant="contained" size="large" sx={{ mt: 3 }} onClick={startNewOrder}>
					New Order
				</Button>
			</Box>
		);
	}

	if (checkoutError) {
		return (
			<Box sx={{ display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", height: "100vh", gap: 2, p: 4, textAlign: "center" }}>
				<Typography variant="h5">Payment didn't go through</Typography>
				<Typography color="text.secondary">Your card wasn't charged. You can try again.</Typography>
				<Button variant="contained" sx={{ mt: 3 }} onClick={() => setCheckoutError("")}>
					Try Again
				</Button>
			</Box>
		);
	}

	if (membershipStep === "info") {
		const canContinue = memberName.trim() && EMAIL_PATTERN.test(memberEmail.trim());
		return (
			<Box sx={{ display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", height: "100vh", gap: 2, p: 4 }}>
				<Typography variant="h5">Pay Membership Dues</Typography>
				<Typography color="text.secondary">$40.00/month -- please enter your details.</Typography>
				<TextField
					sx={{ width: 320 }}
					label="Name"
					value={memberName}
					onChange={(e) => setMemberName(e.target.value)}
					autoFocus
				/>
				<TextField
					sx={{ width: 320 }}
					label="Email"
					type="email"
					value={memberEmail}
					onChange={(e) => setMemberEmail(e.target.value)}
					onKeyDown={(e) => e.key === "Enter" && canContinue && setMembershipStep("confirm")}
				/>
				<Box sx={{ display: "flex", gap: 1, mt: 2 }}>
					<Button onClick={() => setMembershipStep(null)}>Cancel</Button>
					<Button variant="contained" disabled={!canContinue} onClick={() => setMembershipStep("confirm")}>
						Continue
					</Button>
				</Box>
			</Box>
		);
	}

	if (membershipStep === "confirm") {
		return (
			<Box sx={{ display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", height: "100vh", gap: 2, p: 4, textAlign: "center" }}>
				<Typography variant="h5">Confirm Membership Payment</Typography>
				<Typography>{memberName}</Typography>
				<Typography color="text.secondary">{memberEmail}</Typography>
				<Typography variant="h4" sx={{ mt: 2 }}>
					{formatCAD(MEMBERSHIP_DUES_CENTS)}
				</Typography>
				<Box sx={{ display: "flex", gap: 1, mt: 2 }}>
					<Button onClick={() => setMembershipStep("info")}>Back</Button>
					<Button variant="contained" onClick={payMembershipDues}>
						Pay {formatCAD(MEMBERSHIP_DUES_CENTS)}
					</Button>
				</Box>
			</Box>
		);
	}

	return (
		<Box sx={{ display: "flex", height: "100vh" }}>
			<Box sx={{ flex: 1, overflow: "auto", py: 2 }}>
				<Box sx={{ display: "flex", justifyContent: "space-between", alignItems: "center", mx: 2.5, mb: 1 }}>
					<Typography variant="h5">Self-Checkout</Typography>
					<Box sx={{ display: "flex", gap: 1 }}>
						{/* Membership dues is uat/localhost-only for now -- hidden here
						rather than gated deeper, since hiding the sole entry point
						is sufficient to keep it unreachable in production. */}
						{cart.length === 0 && isTestEnvironment && (
							<Button size="small" variant="outlined" onClick={() => setMembershipStep("info")}>
								Pay Membership Dues
							</Button>
						)}
						<Button size="small" onClick={logout}>
							Log out
						</Button>
					</Box>
				</Box>
				{scanMessage && (
					<Typography sx={{ mx: 2.5, mb: 1 }} color="error">
						{scanMessage}
					</Typography>
				)}
				{categories.map((category) => (
					<SelfCheckoutCategory
						key={category.$id}
						category={category}
						items={items}
						onAdd={addItemToCart}
						cartQuantities={cartQuantities}
					/>
				))}
			</Box>

			<Box sx={{ width: 340, borderLeft: "1px solid", borderColor: "divider", display: "flex", flexDirection: "column", p: 2 }}>
				<Typography variant="h6" sx={{ mb: 1 }}>
					Your Order
				</Typography>
				<Box sx={{ flex: 1, overflow: "auto" }}>
					{cart.length === 0 ? (
						<Typography color="text.secondary">Tap an item or scan a barcode to begin.</Typography>
					) : (
						cart.map((item) => (
							<CartItem
								key={item.$id}
								cartItem={item}
								onRemove={removeItemFromCart}
								onIncrement={addItemToCart}
								onDecrement={removeItemFromCart}
							/>
						))
					)}
				</Box>
				<Typography variant="h5" sx={{ display: "flex", justifyContent: "space-between", my: 2 }}>
					<span>Total</span>
					<span>{formatCAD(total)}</span>
				</Typography>
				<Box sx={{ display: "grid", gridTemplateColumns: "3fr 1fr", gap: 0.5 }}>
					<Button
						variant="contained"
						size="large"
						disabled={cart.length === 0}
						onClick={() => {
							lastPurchaseWasMembership.current = false;
							checkout();
						}}
					>
						Pay {formatCAD(total)}
					</Button>
					<IconButton
						variant="contained"
						color="secondary"
						onClick={clearCart}
						aria-label="Clear cart"
						disabled={cart.length === 0}
					>
						<DeleteIcon fontSize="small" />
					</IconButton>
				</Box>
			</Box>
		</Box>
	);
};

export default SelfCheckout;
