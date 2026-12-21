import { unsaid } from './api';
import { MesubClientError } from './errors';
import type { MesubSubscriptionStatus, Settled } from './types';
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
    // The message `terms_signature` is over: other terms need another signature.
    terms: string;
    // When it was first sent, on this clock.
    at: number;
    // A send of it got no answer that says what became of it: it may have been paid.
    lost: boolean;
    // The rest lives with the page: null once it was reloaded.
    signer: Signer | null;
    // The request on its way, shared: a checkout opened meanwhile waits for the same one.
    answer: Promise<Settled> | null;
    // The checkout that speaks for it: the last one opened, even once closed.
    owner: object | null;
    // The merchant's page was told it is subscribed: once, whoever waits.
    told: boolean;
}

/**
 * The sends whose outcome is not known, by the merchant's routes and the plan.
 * Outside the checkout on purpose: closing it, leaving the page of a one-page
 * site or changing the plan forgets the window, never a payment that may have
 * landed. Kept for the tab too, so a reload does not open the way to a second
 * one. What is stored was signed for this one subscription and already sent:
 * Mesub answers it, sent again, from what became of it.
 */
const sends = new Map<string, Sent>();
const PREFIX = 'mesub:sent:';

export const placeOf = (endpoint: string, plan: string) => `${endpoint}\n${plan}`;

export function keepSend(place: string, sent: Sent): void {
    sends.set(place, sent);
    try {
        const { signer: _, answer: __, owner: ___, told: ____, ...stored } = sent;
        sessionStorage.setItem(PREFIX + place, JSON.stringify(stored));
    } catch {
        // Storage refused: kept as long as the page is.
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
    if (held) return held;
    try {
        const stored: unknown = JSON.parse(sessionStorage.getItem(PREFIX + place) ?? 'null');
        if (!isStored(stored)) return null;
        // A reload cut its request: nobody knows what it was answered.
        const sent = {
            ...stored,
            lost: true,
            signer: null,
            answer: null,
            owner: null,
            told: false,
        };
        sends.set(place, sent);
        return sent;
    } catch {
        return null;
    }
}

function isStored(value: unknown): value is Omit<Sent, 'signer' | 'answer' | 'owner' | 'told'> {
    if (typeof value !== 'object' || value === null) return false;
    const { id, signed, terms, payer } = value as Partial<Sent>;
    return (
        typeof id === 'string' &&
        typeof terms === 'string' &&
        typeof payer === 'string' &&
        typeof signed?.transaction === 'string' &&
        typeof signed.terms_signature === 'string'
    );
}

/** As a page freshly opened: for the tests. */
export function forgetSends(): void {
    sends.clear();
}

/**
 * Mesub's refusals that do say the transaction never left: they come after it
 * looked for this very transaction among those it co-signed, or say it cannot
 * be sent at all. Only these end a send that got no answer. Any other word is
 * about the request: a sign-in, a limit, another state of the subscription.
 */
const NEVER_SENT = new Set([
    'transaction_refused',
    'not_our_transaction',
    'terms_expired',
    'terms_missing',
    'terms_changed',
    'terms_used',
    'invalid_terms_signature',
    'seat_cap_reached',
    'comeback_period_rolling',
    'lifetime_access_held',
]);

/** The same submit is being settled by another request, or the subscription moved on since. */
const MOVING = new Set(['submit_in_progress', 'subscription_changed', 'not_awaiting_signature']);

/** Whether a failed submit leaves open that the transaction was sent, or will be. */
export function maySend(error: unknown, lost: boolean): boolean {
    if (unsaid(error)) return true;
    const code = error instanceof MesubClientError ? (error.code ?? '') : '';
    return MOVING.has(code) || (lost && !NEVER_SENT.has(code));
}

/** The statuses of a subscription that was made on Solana, whatever became of it since. */
const MADE: MesubSubscriptionStatus[] = [
    'trialing',
    'active',
    'unpaid',
    'cancelled',
    'stopped',
    'ended',
];

/** What the status of the subscription read back says of its submit. */
export function sendSaid(status: MesubSubscriptionStatus): 'made' | 'never' | 'failed' | 'unknown' {
    if (MADE.includes(status)) return 'made';
    if (status === 'expired' || status === 'superseded') return 'never';
    return status === 'failed' ? 'failed' : 'unknown';
}

/** Past this, a subscription this customer does not hold is another customer's, on the same tab. */
const ANOTHERS_AFTER_MS = 10 * 60_000;

/**
 * Whether that send was another customer's: Mesub knows no such subscription
 * of whoever is signed in now, long after its terms could still be used. Before
 * that, it is said as unknown: a session can end on somebody else.
 */
export function anothers(error: unknown, sent: Sent, now = Date.now()): boolean {
    return (
        error instanceof MesubClientError &&
        error.status === 404 &&
        error.code === 'subscription_not_found' &&
        now - sent.at > ANOTHERS_AFTER_MS
    );
}
