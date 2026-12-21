import { cadence, moment, termsLines } from './format';
import type { MesubSubscription } from './types';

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
    const said = /\bon (\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}) UTC\b/.exec(line?.value ?? '');
    const at = said ? Date.parse(`${said[1]}T${said[2]}:00Z`) : Number.NaN;
    return new Date(Number.isNaN(at) ? now + days * DAY_MS : at).toISOString();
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
export const notResumable = (
    row: Row & Pick<MesubSubscription, 'stop_reason'>,
    now = Date.now(),
): boolean => row.stop_reason === 'merchant' || (neverPaid(row) && !inTrial(row, now));

const count = (days: number) => `${days} ${days === 1 ? 'day' : 'days'}`;

/** `Free for 7 days`: the start of the sentence, which the price and `cancelBefore` end. */
const free = (days: number) => `Free for ${count(days)}`;

/**
 * Every sentence the widget says of a free trial. "Nothing is charged" is the
 * plan's price: the wallet still pays Solana's deposit and fee on its own
 * screen, so none of these says that signing costs nothing.
 */
export const TRIAL = {
    /** The price, where a plan with no trial shows its amount. */
    free,
    after: (price: string, every: string) => `then ${price} ${every}`,
    cancelBefore: (days: number) =>
        days === 1
            ? 'Cancel anytime before it ends and nothing is charged.'
            : `Cancel anytime before day ${days} and nothing is charged.`,
    /** The plan has a trial and this checkout does not: said, as the first payment is now. */
    notThisTime: 'This checkout has no free trial: the first payment is taken now.',

    /** Rows and labels. */
    status: 'Free trial',
    firstCharge: 'First charge',
    ends: 'Trial ends',
    freeUntil: 'Free until',

    /** Under a running trial in the list. With no charge to come, none is promised nor denied. */
    note: (until: string | null, charged: boolean) =>
        !until
            ? 'Free trial. Cancel before it ends and nothing is charged.'
            : charged
              ? `Free trial until ${until}. Cancel before then and nothing is charged.`
              : `Free trial until ${until}.`,
    cancelledNote:
        'Cancelled during the free trial: nothing is charged. Resume before it ends to keep the subscription.',
    overNote:
        'Cancelled. Your free trial is over, and nothing is charged. To come back, subscribe again: the first payment is then taken right away.',

    /** The cancel and resume dialogs. */
    cancelling: (until: string | null) =>
        until
            ? `You keep access until ${until}. Nothing is charged.`
            : 'It stops now. Nothing is charged.',
    resuming: (until: string | null) =>
        until
            ? `Your free trial goes on. The first charge is on ${until}.`
            : 'Your free trial goes on, with the first charge when it ends.',
} as const;

/** Under a trial that runs: until when it is free, and what cancelling does. */
export function trialNote(row: MesubSubscription): string {
    return TRIAL.note(moment(row.trial_ends_at), row.next_charge_at !== null);
}

/** What a refused checkout comes to, for the person at the screen. */
export interface CheckoutRefusal {
    title: string;
    message: string;
    /** The merchant's own setup is at fault: its developer has something to fix. */
    broken: boolean;
}

/**
 * The refusals only the merchant can lift, in the subscriber's words: they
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
                message: `${merchant} stopped this subscription. Contact them to subscribe again.`,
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
    noAnswer: string;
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
    noAnswer:
        'No answer yet on what became of the transaction. Wait a minute, then check again: nothing is paid twice.',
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
    noAnswer:
        'No answer yet on what became of the transaction. Wait a minute, then check again: you are never subscribed twice.',
    busy: (wait) =>
        `Too many requests are being sent at once. Wait ${wait}, then check again: the same transaction is sent, never a second one.`,
    failed: 'Your free trial did not start',
    done: 'Your free trial has started',
    summary: (plan, price, every) => `${plan}, ${price} ${every} after the free trial`,
    transaction: 'Transaction',
});

/** The words of a checkout, by the days of its trial: 0 for none. */
export function checkoutWords(days: number): CheckoutWords {
    return days > 0 ? FREE(days) : PAID;
}
