import { useEffect, useState } from 'react';
import { cadence, moment, noChargeAt, planEnd, termsLines } from './format';
import type { MesubPlan, MesubSubscription, PreparedSubscription } from './types';

const DAY_MS = 24 * 3_600_000;

/** The trial's length in whole days; 0 for none, and from a server that does not say. */
export function trialDays(of: { trial_days?: number | null | undefined }): number {
    const { trial_days: days } = of;
    return Number.isInteger(days) && days! > 0 ? days! : 0;
}

/**
 * How often, as the terms the wallet signs count it: `every 30 days`, never
 * `every month`, since that is what is charged. A day and a week keep their name.
 */
export function termsCadence(hours: number): string {
    return hours > 168 && hours % 24 === 0 ? `every ${hours / 24} days` : cadence(hours);
}

/** How often a subscription is charged: in the terms' words on one that began with a trial. */
export function cadenceOf(row: Pick<MesubSubscription, 'trial_ends_at'>, hours: number): string {
    return row.trial_ends_at ? termsCadence(hours) : cadence(hours);
}

/**
 * When the first charge comes, at the earliest. The terms say it, and it is
 * what the wallet signs; from terms that do not, this clock plus the trial.
 */
export function firstChargeAt(terms: string, days: number, now = Date.now()): string {
    const line = termsLines(terms).find(
        ({ label }) => label === 'First charge' || label === 'Single charge',
    );
    const at = instantIn(line?.value, 'on');
    return new Date(at ?? now + days * DAY_MS).toISOString();
}

/** The instant a term names after that word, `2026-12-23 22:28 UTC`. Null when it names none. */
function instantIn(value: string | undefined, after: 'on' | 'from'): number | null {
    const said = new RegExp(`\\b${after} (\\d{4}-\\d{2}-\\d{2}) (\\d{2}:\\d{2}) UTC\\b`).exec(
        value ?? '',
    );
    const at = said ? Date.parse(`${said[1]}T${said[2]}:00Z`) : Number.NaN;
    return Number.isNaN(at) ? null : at;
}

/**
 * When the second charge comes. A return keeps its billing period: its terms
 * name the date, `Then: 10 USDC every 30 days from 2026-12-23 22:28 UTC`. From
 * terms that name none, one period from now.
 */
export function nextChargeAt(terms: string, hours: number, now = Date.now()): string {
    const line = termsLines(terms).find(({ label }) => label === 'Then');
    const at = instantIn(line?.value, 'from');
    return new Date(at ?? now + hours * 3_600_000).toISOString();
}

/** A checkout that pays nothing, trial aside: a customer let back over what they still held. */
export interface NoCharge {
    // When the next charge comes, at the earliest.
    until: string;
    // The plan's end when it comes first: no charge ever does.
    planEnds: string | null;
}

/** Null for a checkout that pays now or starts a trial, and from a server that does not say. */
export function noChargeOf(
    { no_charge_until: until, terms }: PreparedSubscription,
    plan: Pick<MesubPlan, 'ends_at'>,
): NoCharge | null {
    if (!until || Number.isNaN(Date.parse(until))) return null;
    // The terms name the charges to come when there are any; the plan's end decides without them.
    const goesOn = termsLines(terms.message).some(({ label }) => label === 'Then');
    const over = !goesOn && noChargeAt(Date.parse(until), plan.ends_at);
    return { until, planEnds: over ? plan.ends_at : null };
}

type Row = Pick<MesubSubscription, 'trial_ends_at' | 'current_period_start'>;

/** It began with a trial and no payment ever landed: a period is only served once paid. */
export const neverPaid = (row: Row): boolean =>
    Boolean(row.trial_ends_at) && !row.current_period_start;

/** Never paid, and its trial still runs: cancelled or not, nothing is owed yet. */
export const inTrial = (row: Row, now = Date.now()): boolean =>
    neverPaid(row) && Date.parse(row.trial_ends_at!) > now;

/**
 * A cancellation its subscriber cannot take back, whatever its access: a trial
 * that ended unpaid, where coming back is a new checkout with a payment due,
 * and one the merchant stopped, who alone can let them back in.
 */
const notResumable = (
    row: Row & Pick<MesubSubscription, 'stop_reason'>,
    now = Date.now(),
): boolean => row.stop_reason === 'merchant' || (neverPaid(row) && !inTrial(row, now));

/**
 * Whether a cancellation can be taken back now. The server's date decides; one
 * that does not serve it (absent, not null) leaves it to `notResumable`.
 */
export function resumable(
    row: Row & Pick<MesubSubscription, 'stop_reason' | 'resume_until'>,
    now = Date.now(),
): boolean {
    if (row.resume_until === undefined) return !notResumable(row, now);
    return row.stop_reason !== 'merchant' && Date.parse(row.resume_until ?? '') > now;
}

/**
 * Past its trial's end: the first charge may have been taken since the row was
 * read, so nothing may promise that nothing is charged any more.
 */
export const trialOver = (row: Pick<MesubSubscription, 'trial_ends_at'>, now = Date.now()) =>
    Date.parse(row.trial_ends_at ?? '') <= now;

type Dated = Pick<MesubSubscription, 'trial_ends_at' | 'access_until' | 'next_charge_at'>;

/** The plan ends before the trial does: access stops with the plan, and no first charge comes. */
export const planEndsFirst = (row: Pick<Dated, 'trial_ends_at' | 'access_until'>): boolean =>
    Date.parse(row.access_until ?? '') < Date.parse(row.trial_ends_at ?? '');

/** When a running trial is first charged; null when it never will be. */
export const firstChargeOf = (row: Dated): string | null =>
    planEndsFirst(row) ? null : row.next_charge_at;

/** setTimeout overflows past 24 days: nobody keeps the page open that long. */
const LONGEST_WAIT_MS = 2_000_000_000;

/** Draws the screen again as the trial ends, and as the time to resume runs out. */
export function useDatesPassing(
    row: Pick<MesubSubscription, 'trial_ends_at' | 'resume_until'>,
): void {
    const [passed, setPassed] = useState(0);
    const { trial_ends_at: trialEnd, resume_until: resumeEnd } = row;

    useEffect(() => {
        const waits = [trialEnd, resumeEnd]
            .map((date) => Date.parse(date ?? '') - Date.now())
            .filter((wait) => wait > 0 && wait < LONGEST_WAIT_MS);
        if (waits.length === 0) return;
        const timer = setTimeout(() => setPassed(passed + 1), Math.min(...waits) + 50);
        return () => clearTimeout(timer);
    }, [trialEnd, resumeEnd, passed]);
}

const count = (days: number) => `${days} ${days === 1 ? 'day' : 'days'}`;

/** `Free for 7 days`: the start of the sentence, which the price and `cancelBefore` end. */
const free = (days: number) => `Free for ${count(days)}`;

/**
 * Every sentence the widget says of a free trial. Only Mesub's own charges are
 * promised away: the plan's owner could still pull once on Solana, and the
 * wallet pays Solana's deposit and fee on its own screen.
 */
export const TRIAL = {
    /** The price, where a plan with no trial shows its amount. */
    free,
    after: (price: string, every: string) => `then ${price} ${every}`,
    cancelBefore: (days: number) =>
        days === 1
            ? 'Cancel anytime before it ends and Mesub will charge you nothing.'
            : `Cancel anytime before day ${days} and Mesub will charge you nothing.`,
    /** On the plan's screen only: the wallet is not known yet, and one that comes back has no trial. */
    newOnly: 'For new subscribers',
    /** The plan has a trial and this checkout does not: said, as the first payment is now. */
    notThisTime: 'This checkout has no free trial: the first payment is taken now.',

    /** Rows and labels. */
    status: 'Free trial',
    firstCharge: 'First charge',
    freeUntil: 'Free until',

    /** Under a running trial in the list. */
    note: (until: string | null) =>
        until
            ? `Free trial until ${until}. Cancel before then and Mesub will charge you nothing.`
            : 'Free trial. Cancel before it ends and Mesub will charge you nothing.',
    /** The same with no charge to come, by the plan's end or for a reason not told. */
    noteUncharged: (until: string | null, planEnds: boolean) =>
        !until
            ? 'Free trial.'
            : planEnds
              ? `Free trial until ${until}, when the plan ends: no payment is taken.`
              : `Free trial until ${until}.`,
    /** Its end passed on a page left open: what happened since is not known here. */
    ended: 'Your free trial has ended: the first charge may already have been taken.',
    cancelledNote:
        'Cancelled during the free trial: Mesub will charge you nothing. Resume before it ends to keep the subscription.',
    overNote:
        'Cancelled. Your free trial is over. To come back, subscribe again: the first payment is then taken right away.',

    /** The cancel and resume dialogs. */
    cancelling: (until: string | null) =>
        until
            ? `You keep access until ${until}. Mesub will charge you nothing.`
            : 'It stops now. Mesub will charge you nothing.',
    cancellingLate:
        'Your free trial has ended: the first charge may already have been taken. Cancelling stops any charge after it.',
    /** Cancelled, and the answer carries a paid period: the charge won. */
    cancelledPaid: (until: string | null) =>
        `Your free trial had ended, and the first charge was taken.${
            until ? ` You keep access until ${until}.` : ''
        }`,
    /** Cancelled past its end with nothing paid. Its date is behind: never "until" it. */
    cancelledLate: (access: boolean) =>
        access
            ? 'Your free trial has ended.'
            : 'Your free trial has ended, and this subscription gives no access.',
    resuming: (until: string | null, planEnds: boolean) =>
        !until
            ? 'Your free trial goes on, with the first charge when it ends.'
            : planEnds
              ? `Your free trial goes on until ${until}, when the plan ends: no payment is taken.`
              : `Your free trial goes on. The first charge is on ${until}.`,
    resumingLate:
        'Your free trial has ended. To come back, subscribe again: the first payment is then taken right away.',
} as const;

/**
 * A subscription its merchant stopped, trial or not, or one Mesub stopped as it
 * was resumed too late (`trial_over`). Mesub charges it no more,
 * but only the chain binds the plan's owner: they can pull once each period
 * until a cancel, and a cancel takes effect when the period on Solana ends.
 */
export const STOPPED = {
    note: (access: string) =>
        `Stopped by the merchant, and ${access}. Mesub charges nothing more, but the plan's owner could still charge it until you cancel it. A cancel takes effect when the current period on Solana ends.`,
    /** Resumed from the wallet itself after the trial's end: nobody signed terms for a payment. */
    trialOver: (access: boolean) =>
        `Stopped: you resumed it after its free trial had ended, so ${
            access ? '' : 'it gives no access and '
        }Mesub charges nothing. The plan's owner could still charge it until you cancel it. A cancel takes effect when the current period on Solana ends. To come back, subscribe again: the first payment is then taken right away.`,
    refused: (merchant: string) =>
        `${merchant} stopped this subscription. Contact them to subscribe again.`,
    cancelledNote:
        "Cancelled, after the merchant stopped it. The plan's owner could still charge it until its current period on Solana ends.",
    cancelling: (until: string | null) =>
        `${until ? `You keep access until ${until}. ` : ''}Mesub charges nothing more. The cancel takes effect when the current period on Solana ends: until then, the plan's owner could still charge it.`,
    cancelled: (until: string | null) =>
        `${until ? `You keep access until ${until}. ` : ''}The plan's owner could still charge it until its current period on Solana ends.`,
} as const;

/** A cancellation whose server says until when it can be resumed (`resume_until`). */
export const RESUME = {
    note: (until: string | null, trial: boolean) =>
        `${trial ? 'Cancelled during the free trial: Mesub will charge you nothing.' : 'Cancelled.'} ${
            until ? `Resume before ${until} to keep the subscription.` : 'Resume it to keep it.'
        }`,
    /** Too late to resume. Access can still run: its date is told when it does. */
    late: (access: string | null, trial = false) =>
        `${trial ? 'Cancelled during the free trial: Mesub will charge you nothing.' : 'Cancelled.'} It can no longer be resumed${
            access ? `, and you keep access until ${access}` : ''
        }.`,
} as const;

/** Stopped with its account still good on Solana: Mesub is done with it, the chain is not. */
export const stillOpen = (row: Pick<MesubSubscription, 'stop_reason'>): boolean =>
    row.stop_reason === 'merchant' || row.stop_reason === 'trial_over';

/** Under a trial that runs: until when it is free, and what cancelling does. */
export function trialNote(row: MesubSubscription): string {
    const until = moment(row.access_until ?? row.trial_ends_at);
    if (!firstChargeOf(row)) return TRIAL.noteUncharged(until, planEndsFirst(row));
    return trialOver(row) ? TRIAL.ended : TRIAL.note(until);
}

/** What a refused checkout comes to, for the person at the screen. */
export interface CheckoutRefusal {
    title: string;
    message: string;
    /** The merchant's own setup is at fault: its developer has something to fix. */
    broken: boolean;
}

/**
 * The refusals Mesub words for the merchant, in the subscriber's words: they
 * cannot update a package, pick another length, nor reopen what the merchant
 * stopped (`stopped_by_merchant`, trial or not). Null for any other
 * code. Mesub's words, for the developer, stay on the error.
 */
export function checkoutRefusal(code: string | null, merchant: string): CheckoutRefusal | null {
    switch (code) {
        case 'trial_client_outdated':
        case 'trial_length_unavailable':
            return {
                title: 'Cannot start the free trial',
                message: `This app cannot start this free trial right now. Contact ${merchant} to get it.`,
                broken: true,
            };
        case 'trial_not_available':
            return {
                title: 'No free trial here',
                message: `The free trial is for new subscribers, and this wallet already subscribed to this plan. Contact ${merchant} to subscribe without it.`,
                broken: true,
            };
        case 'stopped_by_merchant':
            return {
                title: 'Cannot subscribe',
                message: STOPPED.refused(merchant),
                broken: false,
            };
        case 'lifetime_access_held':
            return {
                title: 'Cannot subscribe',
                message: 'You already have lifetime access. There is nothing to subscribe to.',
                broken: false,
            };
        default:
            return null;
    }
}

/** What a checkout says at each step that names the payment. */
export interface CheckoutWords {
    /** On the review, before the button: what clicking it starts. */
    approvals(wallet: string): string;
    /** The button that asks for the first signature. */
    go(price: string): string;
    /** While the transaction is built, then while the wallet shows it. */
    preparing: string;
    approve: string;
    step2(price: string, every: string, single: boolean): string;
    /** The money line, while it may still land. */
    pending: string;
    notLanded: string;
    /** It landed, and Mesub could not read yet when: a trial's dates start there. */
    unverified: string;
    noAnswer: string;
    /** Opened again while the last send has no outcome: checked before anything new is signed. */
    before: string;
    /** It landed, and is not the subscription asked for: the title, and whom to see first. */
    odd: string;
    contact(merchant: string): string;
    busy(wait: string): string;
    /** Settled, and nothing landed. */
    failed: string;
    /** Once it went through. */
    done: string;
    summary(plan: string, price: string, every: string): string;
    /** The link to the transaction: it is a receipt when it paid something. */
    transaction: string;
}

/** The first period is paid by the transaction. */
const PAID: CheckoutWords = {
    approvals: (wallet) => `Two approvals in ${wallet}: the terms, then the payment.`,
    go: (price) => `Sign and pay ${price}`,
    preparing: 'Preparing the payment',
    approve: 'Approve the payment',
    step2: (price, every, single) =>
        single
            ? `Step 2 of 2: ${price} now, a single charge.`
            : `Step 2 of 2: ${price} now, then ${price} ${every}.`,
    pending: 'Payment may be pending.',
    notLanded:
        'The transaction has not landed yet. Wait a moment, then check again: nothing is paid twice.',
    unverified:
        'The transaction is on Solana, and Mesub is still checking it. Wait a moment, then check again: nothing is paid twice.',
    noAnswer:
        'No answer yet on what became of the transaction. Wait a minute, then check again: nothing is paid twice.',
    before: 'Your last payment for this plan got no answer. Check what became of it before you pay again.',
    odd: 'Something went wrong after the payment',
    contact: (merchant) => `Contact ${merchant} before you pay again.`,
    busy: (wait) =>
        `Too many payments are being sent at once. Wait ${wait}, then check again: the same payment is sent, never a second one.`,
    failed: 'Payment did not go through',
    done: 'You are subscribed',
    summary: (plan, price, every) => `${plan}, ${price} ${every}`,
    transaction: 'Receipt',
};

/** The transaction starts a trial: it pays nothing of the price. */
const FREE = (days: number): CheckoutWords => ({
    approvals: (wallet) => `Two approvals in ${wallet}: the terms, then the subscription.`,
    go: () => 'Start free trial',
    preparing: 'Preparing the subscription',
    approve: 'Approve the subscription',
    step2: (price, every, single) =>
        `Step 2 of 2: ${free(days).toLowerCase()}, ${
            single ? `then a single charge of ${price}` : TRIAL.after(price, every)
        }.`,
    pending: 'Your free trial may still start.',
    notLanded:
        'The transaction has not landed yet. Wait a moment, then check again: you are never subscribed twice.',
    unverified:
        'Your free trial is on Solana, and Mesub is still checking when it started. Wait a moment, then check again: you are never subscribed twice.',
    noAnswer:
        'No answer yet on what became of the transaction. Wait a minute, then check again: you are never subscribed twice.',
    before: 'Your last try to start this free trial got no answer. Check what became of it before you start again.',
    odd: 'Something went wrong with your free trial',
    contact: (merchant) => `Contact ${merchant} before you start again.`,
    busy: (wait) =>
        `Too many requests are being sent at once. Wait ${wait}, then check again: the same transaction is sent, never a second one.`,
    failed: 'Your free trial did not start',
    done: 'Your free trial has started',
    summary: (plan, price, every) => `${plan}, ${price} ${every} after the free trial`,
    transaction: 'Transaction',
});

/**
 * What a checkout that pays nothing says of the money. "Mesub will charge you
 * nothing" and no more: the wallet still pays Solana's fee, and only the chain
 * binds the plan's owner.
 */
export const NO_CHARGE = {
    price: 'No payment now',
    today: 'Nothing',
    note: ({ until, planEnds }: NoCharge) =>
        planEnds
            ? `Mesub will charge you nothing: the plan ends on ${planEnd(planEnds)}.`
            : `Mesub will charge you nothing before ${moment(until)}.`,
} as const;

/** The transaction lets a customer back: it pays nothing, and starts no trial. */
const BACK = ({ planEnds }: NoCharge): CheckoutWords => ({
    ...FREE(0),
    go: () => 'Sign and subscribe',
    step2: (price, every) =>
        planEnds
            ? 'Step 2 of 2: no payment now, nor later.'
            : `Step 2 of 2: no payment now, ${TRIAL.after(price, every)}.`,
    pending: 'Your subscription may still start.',
    unverified:
        'The transaction is on Solana, and Mesub is still checking it. Wait a moment, then check again: you are never subscribed twice.',
    before: 'Your last try to subscribe got no answer. Check what became of it before you subscribe again.',
    odd: 'Something went wrong with your subscription',
    contact: (merchant) => `Contact ${merchant} before you subscribe again.`,
    failed: 'Your subscription did not start',
    done: 'You are subscribed',
    summary: (plan, price, every) => (planEnds ? plan : `${plan}, ${price} ${every}`),
});

/** The words of a checkout: one that pays nothing before a date, else by the days of its trial. */
export function checkoutWords(days: number, noCharge: NoCharge | null = null): CheckoutWords {
    if (noCharge) return BACK(noCharge);
    return days > 0 ? FREE(days) : PAID;
}
