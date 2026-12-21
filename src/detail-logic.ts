import { brief, grouped, tokenOf, type Brief } from './format';
import type { MesubPayment, MesubPlan, MesubSubscription } from './types';

/** Statuses of a subscription worth opening first: it will be charged, or a payment is owed. */
const LIVE = ['trialing', 'active', 'unpaid'];

/** Then one that is charged no more and not over yet: resumed, or closed later. */
const LEAVING = ['cancelled', 'stopped'];

/** Nothing to manage: checkouts nobody signed, and rows a newer one replaced. */
const NOT_ONE = ['pending', 'expired', 'failed', 'superseded'];

/**
 * The one subscription the Manage window is about: the customer's to that
 * plan, or to any when none is named. One that will be charged before one that
 * was cancelled or stopped, before an ended one, the newest first within each:
 * the one hidden is never one that still takes money. Null when there is none.
 */
export function pickSubscription(
    rows: readonly MesubSubscription[],
    plan?: string | undefined,
): MesubSubscription | null {
    const theirs = rows
        .filter((row) => !NOT_ONE.includes(row.status))
        .filter((row) => plan === undefined || row.plan === plan)
        .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));

    const first = (statuses: string[]) => theirs.find((row) => statuses.includes(row.status));
    return first(LIVE) ?? first(LEAVING) ?? theirs[0] ?? null;
}

/** How one charge reads: a word, and whether it went well, badly, or neither. */
export interface PaymentSaid {
    label: string;
    tone: 'good' | 'bad' | 'none';
}

const REASONS: Record<string, string> = {
    insufficient_balance: 'low balance',
    // The token program's OwnerMismatch: the wallet revoked Mesub's approval, or gave it to another app.
    program_4: 'approval was removed',
};

/**
 * A reason in the spelling Mesub serves: `insufficient_balance`, `program_4`.
 * An older server says `insufficient-balance`, `program:4`; read as the same
 * until Mesub-io/backend#476 is deployed, then this can go.
 */
const snake = (reason: string) => reason.replace(/[-:]/g, '_');

/** A charge in words. An outcome this version does not know is shown as Mesub named it. */
export function paymentSaid(payment: Pick<MesubPayment, 'outcome' | 'reason'>): PaymentSaid {
    const why = payment.reason ? REASONS[snake(payment.reason)] : undefined;

    switch (payment.outcome) {
        case 'paid':
            return { label: 'Paid', tone: 'good' };
        case 'rejected':
            return { label: why ? `Missed, ${why}` : 'Missed', tone: 'bad' };
        case 'skipped':
            return { label: 'Skipped', tone: 'none' };
        case 'blocked':
            return { label: 'Not charged', tone: 'none' };
        default:
            return { label: payment.outcome.toLowerCase().replace(/_/g, ' '), tone: 'none' };
    }
}

/** An amount in the plan's token, or null when the plan could not be read: never a guess. */
export function paidIn(
    amount: string,
    plan: (Pick<MesubPlan, 'decimals' | 'symbol'> & Partial<Pick<MesubPlan, 'token'>>) | undefined,
    format: (amount: string, decimals: number) => string,
): string | null {
    if (!plan || !/^\d+$/.test(amount)) return null;

    return `${grouped(format(amount, plan.decimals))}${symbolOf(plan)}`;
}

/** `paidIn` where it is read fast: short when the rule allows, the exact amount as `title`. */
export function paidBrief(
    amount: string,
    plan: (Pick<MesubPlan, 'decimals' | 'symbol'> & Partial<Pick<MesubPlan, 'token'>>) | undefined,
    format: (amount: string, decimals: number) => string,
): Brief | null {
    if (!plan || !/^\d+$/.test(amount)) return null;
    const { vouched } = tokenOf({ mint: '', ...plan });

    return brief(format(amount, plan.decimals), vouched, symbolOf(plan));
}

/** ` Bonk` after an amount in a list, or nothing: a short mint has no room there. */
export function symbolOf(
    plan: (Pick<MesubPlan, 'symbol'> & Partial<Pick<MesubPlan, 'token'>>) | undefined,
): string {
    if (!plan) return '';
    const token = tokenOf({ mint: '', ...plan });

    return token.named ? ` ${token.unit}` : '';
}

/** `2 / 3`: which retry, out of how many the plan allows. Null when it is not one, or not said. */
export function retryOf(of: {
    retry_number?: number | null | undefined;
    retries_allowed?: number | null | undefined;
}): string | null {
    const { retry_number: number, retries_allowed: allowed } = of;
    if (!Number.isInteger(number) || !Number.isInteger(allowed)) return null;
    return number! > 0 && allowed! > 0 ? `${number} / ${allowed}` : null;
}
