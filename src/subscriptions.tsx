import {
    forwardRef,
    useCallback,
    useEffect,
    useRef,
    useState,
    type ButtonHTMLAttributes,
    type HTMLAttributes,
} from 'react';
import { DEPOSIT } from './deposit';
import { busyFor, signedOut } from './api';
import { useCurrentApi, useMesubInternal } from './context';
import { MesubClientError } from './errors';
import { briefPrice, day, moment, fit, shortAddress } from './format';
import { MesubPurchases } from './purchases';
import { TokenLogo } from './screens';
import {
    cadenceOf,
    firstChargeOf,
    inTrial,
    STOPPED,
    planEndsFirst,
    trialOver,
    neverPaid,
    RESUME,
    resumable,
    TRIAL,
    trialNote,
} from './trial';
import type { MesubAction, MesubPlan, MesubSubscription, MesubSubscriptionList } from './types';

/** A subscription the customer holds, with what it allows now. */
export interface MesubHeldSubscription extends MesubSubscription {
    // Cancel a running one, resume a cancellation still running, close one that is over.
    action: MesubAction | null;
    // A late payment the customer can pay now (Mesub-io/backend#354), see `payNow`.
    payable: boolean;
}

/** What a "Pay now" came to, in the words the widget shows. */
export interface PayNowResult {
    // Sent: the outcome comes with the pull, and the list reads again.
    ok: boolean;
    message: string;
    // Mesub was busy (Mesub-io/backend#499): the seconds before paying again can work.
    retryAfter?: number;
}

/** What `useSubscriptions()` returns. */
export interface UseSubscriptionsResult {
    // `signed-out`: the merchant's server answered 401, nobody is signed in on the site.
    state: 'loading' | 'ready' | 'signed-out' | 'error';
    // Newest first. Checkouts never signed are left out.
    subscriptions: MesubHeldSubscription[];
    // True when the customer has more than the server listed (its newest 500): older ones are missing.
    hasMore: boolean;
    // The server's message, in the error state.
    error: string | null;
    reload(): Promise<void>;
    // Pays that late payment now: nothing to sign. Never throws: a refusal is its `message`.
    payNow(id: string): Promise<PayNowResult>;
    // Opens the dialog for what that subscription allows. Resolves when it closes: the
    // subscription as it is now, or null if nothing changed.
    manage(id: string): Promise<MesubSubscription | null>;
}

// A checkout nobody signed, one that failed, one a newer row replaced: not held.
const HELD = new Set(['trialing', 'active', 'cancelled', 'unpaid', 'stopped', 'ended']);

/**
 * When a cancelled one can be closed: as the server says, else at the end of
 * its access. Never guessed on one that began with a trial: its period on
 * Solana started with the trial, and does not end when its access does.
 */
function closesAt(subscription: MesubSubscription): number {
    const guess = subscription.trial_ends_at
        ? null
        : (subscription.access_until ?? subscription.current_period_end);
    const closable = Date.parse(subscription.closable_from ?? guess ?? '');
    if (!accessOutlasts(subscription)) return closable;
    const access = Date.parse(subscription.access_until ?? '');
    // No date for the chain's side: only one it lets close already waits for the access alone.
    if (Number.isNaN(closable)) return subscription.closable === true ? access : closable;
    return Math.max(closable, access);
}

/**
 * Cancelled, with access that can run past its period on Solana: a trial moves
 * the paid period behind the chain's, so it could close with days still paid.
 * Close waits for the access to end. Only a server that says `resume_until`
 * serves such dates; one that began with a trial and reads as `ended` from the chain's
 * end, with access, is the same.
 */
function accessOutlasts(row: MesubSubscription): boolean {
    return (
        ((row.status === 'ended' && Boolean(row.trial_ends_at)) ||
            (row.status === 'cancelled' && row.resume_until !== undefined)) &&
        row.access &&
        !Number.isNaN(Date.parse(row.access_until ?? ''))
    );
}

function actionOf(subscription: MesubSubscription, now: number): MesubAction | null {
    const { status } = subscription;
    // Mesub says whether the chain lets it close now (Mesub-io/backend#402): an ended one, a
    // cancellation past its end, one stopped because its wallet closed Mesub's access for good.
    // Not while access still runs past the chain's period.
    const running = accessOutlasts(subscription) && Date.parse(subscription.access_until!) > now;
    if (subscription.closable === true && !running) return 'close';
    // Nobody can charge it again, nor bring it back: nothing to cancel. Unless Mesub paid its
    // deposit: Solana then lets it be closed only once cancelled (Mesub-io/backend#742).
    if (
        status === 'stopped' &&
        subscription.stop_reason === 'authority_closed' &&
        subscription.deposit?.paid_by !== 'mesub'
    ) {
        return null;
    }
    if (['trialing', 'active', 'unpaid', 'stopped'].includes(status)) return 'cancel';
    if (status === 'cancelled') {
        const end = closesAt(subscription);
        // Past its end with the page still open: the server will say `ended` next read.
        if (!Number.isNaN(end) && end <= now) return 'close';
        // Cancelled with a payment missed: it cannot be resumed, only closed once it ends.
        return subscription.access && resumable(subscription, now) ? 'resume' : null;
    }
    if (status === 'ended') {
        if (running) return null;
        // A server that says it: not closable means its account is gone, or Mesub cannot close it.
        if (subscription.closable === false) return null;
        // Its account is gone already: closed here, or outside Mesub (`closed_elsewhere`,
        // `authority_closed` before Mesub-io/backend#476).
        const closed = ['closed', 'closed_elsewhere', 'authority_closed'].includes(
            subscription.end_reason ?? '',
        );
        return closed ? null : 'close';
    }
    return null;
}

/**
 * Whether paying a late payment now can succeed (Mesub-io/backend#354): late,
 * not paused, still approved by the wallet, and before `retry_deadline` when
 * there is one. Mesub refuses the rest anyway; the button is not offered.
 */
export function payableOf(row: MesubSubscription, now: number): boolean {
    // Held back for a cause that is not theirs: paying now would meet the same block.
    if (row.status !== 'unpaid' || row.paused || row.blocked_since) return false;
    if (row.late_reason === 'approval_revoked' || row.late_reason === 'authority_closed') {
        return false;
    }
    const deadline = Date.parse(row.retry_deadline ?? '');
    return Number.isNaN(deadline) || deadline > now;
}

/** Said under a list the server cut short. */
export const MORE_NOT_LISTED = 'Only your most recent subscriptions are listed here.';

/** When the list is read again after a Pay now: the pull is queued, then lands on Solana. */
const PAID_READS_MS = [5_000, 15_000, 30_000, 60_000];

export const PAY_NOW_SENT = 'Payment sent. It shows here once the network confirms it.';

/** Why paying now was refused, as the canonical table words it; Mesub's own message otherwise. */
export function payNowRefusal(failure: unknown): string {
    if (!(failure instanceof MesubClientError)) return 'Something went wrong.';
    switch (failure.code) {
        case 'insufficient_balance':
            return `${failure.message} Add funds, then pay again: no retry was spent.`;
        case 'retry_too_soon': {
            const minutes = failure.retryAfter === null ? null : Math.ceil(failure.retryAfter / 60);
            return minutes === null
                ? failure.message
                : `You can pay again in ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}.`;
        }
        case 'unavailable': {
            // The queue refused it (Mesub-io/backend#499): nothing was queued, pay again after the wait.
            return busyFor(failure) === null
                ? failure.message
                : "Mesub can't take the payment right now. Nothing was charged.";
        }
        case 'retries_spent':
            return 'No retries are left for this period.';
        case 'retry_deadline_passed':
            return 'It is too late to pay this period: the subscription stops at its end.';
        default:
            return failure.message;
    }
}

/** The signed-in customer's subscriptions, read from the merchant's server, and what each allows. */
export function useSubscriptions(): UseSubscriptionsResult {
    const { api, revision, manage: open } = useMesubInternal();

    const [state, setState] = useState<UseSubscriptionsResult['state']>('loading');
    const [rows, setRows] = useState<MesubSubscription[]>([]);
    const [hasMore, setHasMore] = useState(false);
    const [error, setError] = useState<string | null>(null);
    // Set by the first read: nothing is dated before it, and Next.js refuses a clock as it prerenders.
    const [now, setNow] = useState(0);

    // The latest read wins: an older answer arriving late is dropped.
    const read = useRef(0);
    const isCurrent = useCurrentApi();
    // Whose rows are held: a read that fails keeps them for that api only.
    const shownFrom = useRef(api);

    const show = useCallback(
        (served: MesubSubscriptionList) => {
            shownFrom.current = api;
            setRows(served.subscriptions.filter((row) => HELD.has(row.status)));
            setHasMore(served.has_more);
            setNow(Date.now());
            setError(null);
            setState('ready');
        },
        [api],
    );

    const reload = useCallback(async () => {
        if (!isCurrent(api)) return;
        const id = ++read.current;
        try {
            const served = await api.subscriptions();
            if (!isCurrent(api) || id !== read.current) return;
            show(served);
        } catch (failure) {
            if (!isCurrent(api) || id !== read.current) return;
            if (signedOut(failure)) {
                setRows([]);
                setHasMore(false);
                setError(null);
                setState('signed-out');
                return;
            }
            if (shownFrom.current !== api) {
                setRows([]);
                setHasMore(false);
            }
            setError(
                failure instanceof MesubClientError ? failure.message : 'Something went wrong.',
            );
            setState('error');
        }
    }, [api, isCurrent, show]);

    /** Read behind the list on screen: one that fails leaves it as it is. */
    const refresh = useCallback(async () => {
        if (!isCurrent(api)) return;
        const id = read.current;
        const served = await api.subscriptions().catch(() => null);
        // A read asked for since says more, and is not dropped for this one.
        if (!served || !isCurrent(api) || id !== read.current) return;
        read.current++;
        show(served);
    }, [api, isCurrent, show]);

    // The reads still to come after a Pay now, none once the list is gone. Always as who is on
    // screen by then: a `fetch` that changed may be the same customer's, or another's.
    const later = useRef<ReturnType<typeof setTimeout>[]>([]);
    const onScreen = useRef({ api, refresh });
    onScreen.current = { api, refresh };
    useEffect(() => () => later.current.splice(0).forEach(clearTimeout), []);

    // On mount, and each time a subscription was made or changed through the widget.
    useEffect(() => {
        void reload();
    }, [reload, revision]);

    // A cancellation reaching its end turns closable, and one whose trial ends can no
    // longer be resumed. A running trial that ends is no longer promised free. Weigh the
    // dates again then.
    useEffect(() => {
        const ends = rows
            .filter((row) => ['cancelled', 'trialing', 'ended'].includes(row.status))
            .flatMap((row) => [
                row.status === 'trialing' ? Number.NaN : closesAt(row),
                Date.parse(row.trial_ends_at ?? ''),
                Date.parse(row.resume_until ?? ''),
            ])
            .filter((end) => !Number.isNaN(end) && end > now);
        if (ends.length === 0) return;
        // setTimeout overflows past 24 days: nobody keeps the page open that long.
        const wait = Math.min(Math.min(...ends) - now + 1000, 2_000_000_000);
        const timer = setTimeout(() => setNow(Date.now()), wait);
        return () => clearTimeout(timer);
    }, [rows, now]);

    const subscriptions = rows.map((row) => ({
        ...row,
        action: actionOf(row, now),
        payable: payableOf(row, now),
    }));

    const latest = useRef(subscriptions);
    latest.current = subscriptions;
    const manage = useCallback(
        async (id: string): Promise<MesubSubscription | null> => {
            const held = latest.current.find((row) => row.id === id);
            if (!held?.action) return null;
            const { action, payable: _, ...subscription } = held;
            return open({ subscription, action });
        },
        [open],
    );

    const payNow = useCallback(
        async (id: string): Promise<PayNowResult> => {
            try {
                await api.payNow(id);
            } catch (failure) {
                const wait = busyFor(failure);
                // Paid meanwhile: the list says it.
                if (
                    failure instanceof MesubClientError &&
                    failure.code === 'subscription_not_late'
                ) {
                    void onScreen.current.refresh();
                }
                return {
                    ok: false,
                    message: payNowRefusal(failure),
                    ...(wait === null ? {} : { retryAfter: wait }),
                };
            }
            // Still late until the pull lands, in seconds or so: read until the list says it.
            if (isCurrent(onScreen.current.api)) {
                void onScreen.current.refresh();
                later.current.push(
                    ...PAID_READS_MS.map((wait) =>
                        setTimeout(() => {
                            const row = latest.current.find((each) => each.id === id);
                            if (row?.status === 'unpaid') void onScreen.current.refresh();
                        }, wait),
                    ),
                );
            }
            return { ok: true, message: PAY_NOW_SENT };
        },
        [api, isCurrent],
    );

    return { state, subscriptions, hasMore, error, reload, payNow, manage };
}

/** Parked by its merchant, and running otherwise: once cancelled or over, that is what it is. */
export const parked = (row: Pick<MesubSubscription, 'paused' | 'status'>): boolean =>
    row.paused && ['trialing', 'active', 'unpaid'].includes(row.status);

export const STATUS: Record<string, string> = {
    trialing: TRIAL.status,
    active: 'Active',
    unpaid: 'Payment late',
    cancelled: 'Cancelled',
    stopped: 'Stopped',
    ended: 'Ended',
};

const ACTION: Record<MesubAction, string> = { cancel: 'Cancel', resume: 'Resume', close: 'Close' };

/** The one date that matters now: the next charge, the next try, or when access ends. */
export function fact(row: MesubHeldSubscription): { term: string; date: string } | null {
    const pick = (term: string, iso: string | null) => {
        const date = moment(iso);
        return date ? { term, date } : null;
    };
    if (row.status === 'cancelled' || (row.status === 'ended' && accessOutlasts(row))) {
        return row.access ? pick('Access until', row.access_until ?? row.current_period_end) : null;
    }
    // On Free no try of Mesub's comes: what is left is the date to pay by.
    if (row.status === 'unpaid') {
        return pick('Next try', row.next_retry_at) ?? pick('Pay by', row.retry_deadline);
    }
    if (row.status === 'trialing') {
        return (
            pick(TRIAL.firstCharge, firstChargeOf(row)) ??
            pick('Access until', row.access_until ?? row.trial_ends_at ?? null)
        );
    }
    if (row.status === 'active') {
        // No charge to come, in the last period of a plan that ends: what is left is its access.
        return pick('Next charge', row.next_charge_at) ?? pick('Access until', row.access_until);
    }
    return null;
}

/**
 * When it can be closed, when not yet: the date Mesub serves (Mesub-io/backend#402),
 * the end of the period a cancellation set. Null once it can be, or with no date known.
 */
export function closeFrom(row: MesubHeldSubscription): string | null {
    if (row.closable !== false || row.action === 'close') return null;
    if (!row.closable_from || !accessOutlasts(row)) return moment(row.closable_from);
    return moment(new Date(closesAt(row)).toISOString());
}

/**
 * A row knows its own subscription, not what else the customer holds: a lifetime purchase
 * lets them in all the same. So access is only ever said over of this subscription.
 */
const NO_ACCESS = 'this subscription no longer gives access';

/** Why it stopped, by `stop_reason`, in the words the subscriber reads. */
function stoppedNote(row: MesubHeldSubscription): string {
    const open =
        "Its subscription account stays open on your wallet, so the plan's owner could still charge it: cancel it if you are not coming back.";
    switch (row.stop_reason) {
        case 'out_of_retries':
            return `Stopped: every retry of the missed payment failed, and ${NO_ACCESS}. ${open}`;
        case 'retry_deadline_passed':
            return `Stopped: the missed payment was not paid by the date to pay by, and ${NO_ACCESS}. ${open}`;
        case 'authority_closed':
            return `Stopped: your wallet's approval for this token was closed for good, so no payment can go through any more, and ${NO_ACCESS}.${
                row.action === 'close'
                    ? ` ${DEPOSIT.closeNow(row.deposit)}`
                    : row.action === 'cancel'
                      ? ' Cancel it, then close it once its current period ends, to be able to subscribe again.'
                      : ''
            }`;
        case 'merchant': {
            // The merchant chose when access stops: now, or at the end of what was paid or free.
            const until = row.access ? moment(row.access_until) : null;
            const access = until
                ? `you keep access until ${until}`
                : row.access
                  ? 'you keep access for now'
                  : NO_ACCESS;
            return STOPPED.note(access);
        }
        case 'trial_over':
            return STOPPED.trialOver(row.access);
        default:
            return 'Stopped after missed payments. Nothing more is charged.';
    }
}

/** What to do or expect, in a sentence, when the status alone does not say. Null on a healthy one. */
export function noteOf(row: MesubHeldSubscription): string | null {
    // Parked after its trial's end: the charge may have gone before it was, as the cancel window says.
    if (parked(row) && row.status === 'trialing' && trialOver(row) && !planEndsFirst(row)) {
        return TRIAL.ended;
    }
    if (parked(row)) {
        return `Parked: nothing is charged while it is.${row.access ? '' : ' It gives no access.'}`;
    }
    // Never whose cause it is: the merchant's setup is not the subscriber's to read.
    if (row.blocked_since && ['trialing', 'active', 'unpaid'].includes(row.status)) {
        const until = moment(row.access_until);
        const access = !row.access
            ? ', but this subscription gives no access until they start again'
            : until
              ? `, and your access runs until ${until}`
              : '';
        return `Payments are on hold for now. There is nothing for you to do${access}.`;
    }
    if (row.status === 'trialing') return trialNote(row);
    if (row.status === 'unpaid') {
        // Adding funds only fixes a low balance: said for that, and when Mesub names no reason.
        if (row.late_reason === 'approval_revoked') {
            return 'The last payment did not go through. This wallet no longer lets Mesub charge it: adding funds will not fix it.';
        }
        if (row.late_reason === 'authority_closed') {
            return 'The last payment did not go through. This wallet closed its authorisation: it can no longer be charged.';
        }
        if (row.next_retry_at) {
            return 'The last payment did not go through. Add funds to the wallet, then pay now, with nothing to sign; otherwise Mesub tries again at the next try.';
        }
        return row.retry_deadline
            ? 'The last payment did not go through, so this subscription gives no access. Add funds to the wallet, then pay now, with nothing to sign, before the date to pay by.'
            : 'The last payment did not go through. Add funds to the wallet, then pay now.';
    }
    if (row.status === 'cancelled') {
        if (row.action === 'close') return `Cancelled, and over. ${DEPOSIT.closeNow(row.deposit)}`;
        // Theirs to reopen, not the subscriber's: no Resume is spoken of.
        if (row.stop_reason === 'merchant') {
            return `${STOPPED.cancelledNote} ${DEPOSIT.closeOnceEnded(row.deposit)}`;
        }
        // The server says until when it can be resumed, which can be before its access ends.
        if (row.resume_until !== undefined && row.access && !(neverPaid(row) && !inTrial(row))) {
            return row.action === 'resume'
                ? RESUME.note(moment(row.resume_until), inTrial(row))
                : RESUME.late(moment(row.access_until), inTrial(row));
        }
        if (row.access && inTrial(row)) return TRIAL.cancelledNote;
        // Its trial ended with nothing paid: no payment was missed.
        if (neverPaid(row)) {
            return `${TRIAL.overNote} ${DEPOSIT.closeOnceEnded(row.deposit)}`;
        }
        // Paid up, and its access over before Solana's own period is.
        if (!row.access && row.payment_status === 'paid') {
            return `Cancelled, and ${NO_ACCESS}. ${DEPOSIT.closeOnceEnded(row.deposit)}`;
        }
        // Cancelled with a payment missed: no resume, and the payment is not collected.
        if (!row.access) {
            return `Cancelled. Your last payment was missed, so this subscription gives no access, and Mesub will not collect that payment. ${DEPOSIT.closeOnceEnded(row.deposit)}`;
        }
        return 'Cancelled. Resume before the end to keep it.';
    }
    if (row.status === 'stopped') return stoppedNote(row);
    if (row.status === 'ended') {
        const access = accessOutlasts(row) ? moment(row.access_until) : null;
        if (access && row.action !== 'close') return `Ended. You keep access until ${access}.`;
        return row.action === 'close'
            ? `Ended. ${DEPOSIT.closeNow(row.deposit)}`
            : 'Ended. Nothing more is charged.';
    }
    return null;
}

/** The plans named by the rows, read best effort: a slug stands in for one that cannot be read. */
function usePlans(slugs: string[]): Record<string, MesubPlan> {
    const { plan } = useMesubInternal();
    const [plans, setPlans] = useState<Record<string, MesubPlan>>({});
    const key = [...new Set(slugs)].sort().join(',');

    useEffect(() => {
        let live = true;
        for (const slug of key ? key.split(',') : []) {
            plan(slug).then(
                (served) => live && setPlans((known) => ({ ...known, [slug]: served })),
                () => undefined,
            );
        }
        return () => {
            live = false;
        };
    }, [key, plan]);

    return plans;
}

/** "Pay now", and what came of it, read out where it was clicked. */
export function PayNow({ pay }: { pay(): Promise<PayNowResult> }) {
    const [busy, setBusy] = useState(false);
    const [said, setSaid] = useState<PayNowResult | null>(null);
    // Mesub was busy: the button waits this many seconds, then can be pressed again.
    const [wait, setWait] = useState(0);

    useEffect(() => {
        if (wait <= 0) return;
        const timer = setTimeout(() => {
            setWait(wait - 1);
            if (wait === 1) setSaid(null);
        }, 1000);
        return () => clearTimeout(timer);
    }, [wait]);

    async function click() {
        setBusy(true);
        try {
            const result = await pay();
            setSaid(result);
            setWait(result.retryAfter ?? 0);
        } finally {
            setBusy(false);
        }
    }

    const tone = said?.ok ? 'sent' : wait > 0 ? 'wait' : 'refused';
    return (
        <div data-mesub-pay-now="">
            <button
                type="button"
                data-mesub-action="pay-now"
                disabled={busy || wait > 0}
                aria-busy={busy || undefined}
                onClick={() => void click()}
            >
                {wait > 0 ? `Pay again in ${wait} s` : 'Pay now'}
            </button>
            {said ? (
                <p role={said.ok ? 'status' : 'alert'} data-mesub-pay-now-said={tone}>
                    {said.message}
                </p>
            ) : null}
        </div>
    );
}

export interface ManageSubscriptionsProps extends HTMLAttributes<HTMLDivElement> {
    // Called when one was cancelled, resumed or closed.
    onChanged?: ((subscription: MesubSubscription) => void) | undefined;
    // Lists what the customer bought once under them. The provider's `purchases` by default.
    purchases?: boolean | undefined;
}

/**
 * The signed-in customer's subscriptions, each with its status, its next date
 * and the one thing it allows now. Styled by its data-mesub-* attributes.
 */
export function ManageSubscriptions({ onChanged, purchases, ...rest }: ManageSubscriptionsProps) {
    const { theme, purchases: listsPurchases } = useMesubInternal();
    const { state, subscriptions, hasMore, error, reload, payNow, manage } = useSubscriptions();
    const plans = usePlans(subscriptions.flatMap((row) => (row.plan ? [row.plan] : [])));
    const [retrying, setRetrying] = useState(false);

    async function act(id: string) {
        const changed = await manage(id);
        if (changed) onChanged?.(changed);
    }

    async function retry() {
        setRetrying(true);
        try {
            await reload();
        } finally {
            setRetrying(false);
        }
    }

    let body;
    if (state === 'loading') {
        body = (
            <p data-mesub-notice="" role="status" aria-busy="true">
                Loading your subscriptions
            </p>
        );
    } else if (state === 'signed-out') {
        body = <p data-mesub-empty="signed-out">Sign in on this site to see your subscriptions.</p>;
    } else if (state === 'error') {
        body = (
            <>
                <p role="alert" data-mesub-error="">
                    {error}
                </p>
                <button
                    type="button"
                    data-mesub-retry=""
                    disabled={retrying}
                    aria-busy={retrying || undefined}
                    onClick={() => void retry()}
                >
                    Try again
                </button>
            </>
        );
    } else if (subscriptions.length === 0 && !hasMore) {
        body = <p data-mesub-empty="none">You have no subscription yet.</p>;
    } else {
        body = (
            <ul data-mesub-subscription-list="" aria-label="Your subscriptions">
                {subscriptions.map((row) => {
                    const plan = row.plan ? plans[row.plan] : undefined;
                    const dated = fact(row);
                    const name = plan?.name ?? row.plan ?? 'Subscription';
                    const since = day(row.confirmed_at);
                    const note = noteOf(row);
                    const price = plan ? briefPrice(plan) : null;
                    return (
                        <li key={row.id} data-mesub-subscription={row.id}>
                            <div data-mesub-subscription-head="">
                                {plan?.logo_url ? (
                                    <img data-mesub-logo="" src={plan.logo_url} alt="" />
                                ) : (
                                    <span data-mesub-logo="" aria-hidden="true">
                                        {name.slice(0, 1).toUpperCase()}
                                    </span>
                                )}
                                <div data-mesub-subscription-name="">
                                    <strong>{name}</strong>
                                    {plan ? <span>by {plan.project_name}</span> : null}
                                </div>
                                <span data-mesub-status={parked(row) ? 'paused' : row.status}>
                                    {parked(row) ? 'Parked' : (STATUS[row.status] ?? row.status)}
                                </span>
                            </div>
                            {plan && price ? (
                                <p data-mesub-subscription-price="">
                                    <strong title={price.title} data-mesub-fit={fit(price.text)}>
                                        <TokenLogo plan={plan} />
                                        {price.text}
                                    </strong>{' '}
                                    {cadenceOf(row, plan.period_hours)}
                                </p>
                            ) : null}
                            <dl data-mesub-summary="">
                                {dated ? (
                                    <div data-mesub-row="">
                                        <dt>{dated.term}</dt>
                                        <dd>{dated.date}</dd>
                                    </div>
                                ) : null}
                                {since ? (
                                    <div data-mesub-row="">
                                        <dt>Since</dt>
                                        <dd>{since}</dd>
                                    </div>
                                ) : null}
                                {closeFrom(row) ? (
                                    <div data-mesub-row="">
                                        <dt>Close from</dt>
                                        <dd>{closeFrom(row)}</dd>
                                    </div>
                                ) : null}
                                <div data-mesub-row="">
                                    {/* Nothing left it yet on a trial. */}
                                    <dt>{neverPaid(row) ? 'Pays from' : 'Paid from'}</dt>
                                    <dd title={row.wallet}>{shortAddress(row.wallet)}</dd>
                                </div>
                            </dl>
                            {note ? <p data-mesub-subscription-note="">{note}</p> : null}
                            {row.payable ? <PayNow pay={() => payNow(row.id)} /> : null}
                            {row.action ? (
                                <button
                                    type="button"
                                    data-mesub-action={row.action}
                                    onClick={() => void act(row.id)}
                                >
                                    {ACTION[row.action]}
                                </button>
                            ) : null}
                        </li>
                    );
                })}
            </ul>
        );
    }

    return (
        <div
            {...rest}
            data-mesub-subscriptions=""
            data-mesub-state={state}
            data-mesub-theme={theme}
        >
            {body}
            {state === 'ready' && hasMore ? (
                <p data-mesub-subscription-note="">{MORE_NOT_LISTED}</p>
            ) : null}
            {(purchases ?? listsPurchases) ? <MesubPurchases aria-label="Your purchases" /> : null}
        </div>
    );
}

export interface ManageButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
    // The plan whose subscription it opens. Left out: the customer's live one, whatever the plan.
    plan?: string | undefined;
}

/**
 * Opens the customer's subscription to a plan in the Mesub window: how it
 * stands, what comes next, what was charged, and cancel, resume or close.
 */
export const ManageButton = forwardRef<HTMLButtonElement, ManageButtonProps>(function ManageButton(
    { plan, children, onClick, ...rest },
    ref,
) {
    const { openSubscription, theme } = useMesubInternal();

    return (
        <button
            type="button"
            {...rest}
            ref={ref}
            data-mesub-manage-button=""
            data-mesub-theme={theme}
            onClick={(event) => {
                onClick?.(event);
                if (!event.defaultPrevented) openSubscription(plan);
            }}
        >
            {children ?? 'Manage subscription'}
        </button>
    );
});
