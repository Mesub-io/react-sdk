import { unsaid, type MesubApi } from './api';
import { MesubClientError } from './errors';
import type { MesubSubscriptionStatus, Settled } from './types';
import type { NoCharge } from './trial';
import type { Signer } from './wallet';

/** What was handed to submit, until its outcome is known. "Check again" sends exactly that. */
export interface Sent {
    id: string;
    signed: { transaction: string; terms_signature: string };
    // The wallet that pays, for the done screen.
    payer: string;
    signature: string | null;
    // Where the terms said it can be stopped, for the done screen.
    cancelUrl: string | null;
    // Whether the terms signed were for one charge: the receipt says the same.
    single: boolean;
    // The days of the free trial they gave, 0 for none.
    trial: number;
    // Set when they pay nothing before a date. Absent from what an older version stored.
    noCharge?: NoCharge | null;
    // The message `terms_signature` is over: other terms need another signature.
    terms: string;
    // When it was last sent, on this clock.
    asked: number;
    // When Mesub first said its terms are too old, after a send that got no answer.
    termsOver?: number | undefined;
    // A send of it got no answer that says what became of it: it may have been paid.
    lost: boolean;
    // The rest lives with the page: null once it was reloaded.
    signer: Signer | null;
    // The request on its way, shared: a checkout opened meanwhile waits for the same one.
    answer: Promise<Settled> | null;
    // What that request was made with: another one since may be another customer's.
    by: MesubApi | null;
    // The checkout that speaks for it: the last one opened, even once closed.
    owner: object | null;
    // The merchant's page was told it is subscribed: once, whoever waits.
    told: boolean;
    // Known to be of whoever is signed in now: another customer never sees its transaction.
    theirs: boolean;
    // It is in the tab's storage too: taken out of there by the page, it is forgotten here.
    stored: boolean;
}

/**
 * The sends whose outcome is not known, by the merchant's routes and the plan.
 * Outside the checkout on purpose: closing it, leaving the page of a one-page
 * site or changing the plan forgets the window, never a payment that may have
 * landed. Kept for the tab too, so a reload does not open the way to a second
 * one. What is stored was signed for this one subscription and already sent:
 * Mesub answers it, sent again, from what became of it. One per plan: the last.
 */
const sends = new Map<string, Sent>();
const PREFIX = 'mesub:sent:';

export const placeOf = (endpoint: string, plan: string) => `${endpoint}\n${plan}`;

export function keepSend(place: string, sent: Sent): void {
    sends.set(place, sent);
    try {
        const { id, signed, payer, signature, cancelUrl, single, trial, terms } = sent;
        const { noCharge, asked, termsOver } = sent;
        const kept = { id, signed, payer, signature, cancelUrl, single, trial, terms };
        sessionStorage.setItem(
            PREFIX + place,
            JSON.stringify({ ...kept, noCharge, asked, termsOver }),
        );
        sent.stored = true;
    } catch {
        // Storage refused: kept as long as the page is.
        sent.stored = false;
    }
}

/** Its outcome is known, or another one took its place. */
export function dropSend(place: string, sent: Sent): void {
    const held = sends.get(place);
    if (held && held !== sent) return;
    sends.delete(place);
    try {
        sessionStorage.removeItem(PREFIX + place);
    } catch {
        // As above.
    }
}

/** The send of that plan still without an outcome, or null. */
export function heldSend(place: string): Sent | null {
    const held = sends.get(place);
    try {
        const text = sessionStorage.getItem(PREFIX + place);
        // Cleared by the page, as its customer signed out.
        if (held?.stored && text === null) {
            sends.delete(place);
            return null;
        }
        if (held) return held;
        const stored: unknown = JSON.parse(text ?? 'null');
        if (!isStored(stored)) return null;
        // A reload cut its request: nobody knows what it was answered.
        const sent = {
            ...stored,
            lost: true,
            signer: null,
            answer: null,
            by: null,
            owner: null,
            told: false,
            theirs: false,
            stored: true,
        };
        sends.set(place, sent);
        return sent;
    } catch {
        return held ?? null;
    }
}

type Stored = Omit<
    Sent,
    'lost' | 'signer' | 'answer' | 'by' | 'owner' | 'told' | 'theirs' | 'stored'
>;

function isStored(value: unknown): value is Stored {
    if (typeof value !== 'object' || value === null) return false;
    const { id, signed, terms, payer, asked } = value as Partial<Sent>;
    return (
        typeof id === 'string' &&
        typeof terms === 'string' &&
        typeof payer === 'string' &&
        typeof asked === 'number' &&
        typeof signed?.transaction === 'string' &&
        typeof signed.terms_signature === 'string'
    );
}

/** As a page freshly opened: for the tests. */
export function forgetSends(): void {
    sends.clear();
}

/**
 * Mesub's refusals that prove, whichever tab or process sent it before, that
 * the transaction was not sent and never will be. Only these end a send that
 * got no answer, each for the reason beside it, read in Mesub's submit. The
 * rule for a new one: Mesub says it after it looked for this transaction among
 * those it co-signed, and no earlier request still running can send it after.
 *
 * Left out, as an earlier send may have landed, or still land:
 * - not_our_transaction: said before Mesub looks for it, by the transaction
 *   built last, and another tab may have had one built since;
 * - terms_changed, seat_cap_reached, comeback_period_rolling,
 *   lifetime_access_held: an earlier request may have passed that check
 *   before it turned, and be sending it;
 * - terms_used: an earlier request may have taken the terms over, not spent yet;
 * - transaction_expired: the same, on a transaction it sent just in time.
 */
const NEVER_SENT = new Set([
    // Terms pay for one co-signature: this request took it, and the network refused it unsent.
    'transaction_refused',
    // The same bytes get the same verdict each time: no request of these ever passed it.
    'invalid_terms_signature',
    // None left to spend, and looked for once more after that: nobody spent them on this one.
    'terms_missing',
    // Unspent and too old to be, once no request that found them good can still run: see below.
    'terms_expired',
]);

/** What a request that found the terms good may still take to spend them, clocks included. */
const TERMS_SPENT_WITHIN_MS = 60_000;

/** The same submit is being settled by another request, or the subscription moved on since. */
const MOVING = new Set(['submit_in_progress', 'subscription_changed', 'not_awaiting_signature']);

/** Whether a failed submit leaves open that the transaction was sent, or will be. */
export function maySend(error: unknown, sent: Sent, now = Date.now()): boolean {
    if (unsaid(error)) return true;
    const code = error instanceof MesubClientError ? (error.code ?? '') : '';
    if (MOVING.has(code)) return true;
    if (!sent.lost) return false;
    if (code === 'terms_expired') {
        // Believed the second time, a minute after the first.
        sent.termsOver ??= now;
        return now - sent.termsOver < TERMS_SPENT_WITHIN_MS;
    }
    return !NEVER_SENT.has(code);
}

/**
 * Past this, an answer may be to a second send of the merchant's own server:
 * `@mesub/node` waits 10 seconds before it sends again a submit that got none.
 */
const REPLAYED_AFTER_MS = 9_000;

export const replayed = (sent: Sent, now = Date.now()): boolean =>
    now - sent.asked >= REPLAYED_AFTER_MS;

/** The statuses of a subscription that was made on Solana, whatever became of it since. */
const MADE: MesubSubscriptionStatus[] = [
    'trialing',
    'active',
    'unpaid',
    'cancelled',
    'stopped',
    'ended',
    // Paid, then replaced as the wallet came back.
    'superseded',
];

/** What the status of the subscription read back says of its submit. */
export function sendSaid(status: MesubSubscriptionStatus): 'made' | 'never' | 'failed' | 'unknown' {
    if (MADE.includes(status)) return 'made';
    if (status === 'expired') return 'never';
    return status === 'failed' ? 'failed' : 'unknown';
}

/** Mesub knows no such subscription of whoever is signed in now: another customer made that send. */
export const anothers = (error: unknown): boolean =>
    error instanceof MesubClientError &&
    error.status === 404 &&
    error.code === 'subscription_not_found';
