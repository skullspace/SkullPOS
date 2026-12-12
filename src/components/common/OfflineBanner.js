/**
 * OfflineBanner.js - the one place a till says "the internet is down" and "a payment is still
 * waiting to be saved". Pinned to the top of every screen (rendered from App.js).
 *
 *   - Offline: red. New sales are paused (checkout.js refuses to start one) until it's back.
 *   - Payments waiting: amber, with each leg's amount, so nobody charges a card twice. They save
 *     themselves once the connection is back (outboxFlusher.js).
 *   - Payments the server refused after the outage: red, until someone taps Dismiss - those need
 *     a human (for a card, money was taken).
 */
import React, { useEffect, useState } from "react";
import { Alert, Box, Button, Stack } from "@mui/material";
import { useOnline } from "../../utils/connectivity";
import { dismissNeedsAttention, listNeedsAttention, listPending, subscribeOutbox } from "../../utils/paymentOutbox";
import { formatCAD } from "../../utils/format";

const METHOD_LABELS = { stripe: "card", cash: "cash", giftcard: "gift card" };

function useOutbox() {
	const [state, setState] = useState(() => ({ pending: listPending(), attention: listNeedsAttention() }));
	useEffect(() => {
		const refresh = () => setState({ pending: listPending(), attention: listNeedsAttention() });
		refresh();
		const unsubscribe = subscribeOutbox(refresh);
		// Another tab, or a flush that finished, can change storage too.
		const timer = setInterval(refresh, 5000);
		return () => {
			unsubscribe();
			clearInterval(timer);
		};
	}, []);
	return state;
}

export default function OfflineBanner() {
	const online = useOnline();
	const { pending, attention } = useOutbox();
	if (online && pending.length === 0 && attention.length === 0) return null;

	const describe = (leg) => `${formatCAD(leg.amount || 0)} ${METHOD_LABELS[leg.method] || leg.method}`;

	return (
		<Box sx={{ position: "sticky", top: 0, zIndex: (theme) => theme.zIndex.modal + 1 }}>
			<Stack spacing={0.5}>
				{!online ? (
					<Alert severity="error" variant="filled" role="alert">
						Offline -- this till can't reach the server. New sales are paused until the connection is back; it reconnects
						automatically.
					</Alert>
				) : null}
				{pending.length ? (
					<Alert severity="warning" variant="filled" role="status">
						{pending.length === 1 ? "1 payment is" : `${pending.length} payments are`} waiting to be saved (
						{pending.map(describe).join(", ")}). They save automatically when the connection is back. Do NOT charge these
						again.
					</Alert>
				) : null}
				{attention.map((leg) => (
					<Alert
						key={leg.legId}
						severity="error"
						variant="filled"
						action={
							<Button color="inherit" size="small" onClick={() => dismissNeedsAttention(leg.legId)}>
								Dismiss
							</Button>
						}>
						A queued {describe(leg)} payment was refused by the server after the outage: {leg.error}. Check transaction{" "}
						{leg.transactionId}
						{leg.paymentIntentId ? ` (Stripe ${leg.paymentIntentId})` : ""} in Transactions.
					</Alert>
				))}
			</Stack>
		</Box>
	);
}
