import { useWallets, type UiWallet } from '@wallet-standard/react';
import { useEffect, useId, useRef, useState } from 'react';
import {
    busyFor,
    deadlineOf,
    routeMissing,
    signedOut,
    termsDeadlineOf,
    unreachable,
    type MesubApi,
} from './api';
import { useMesubInternal, type SubscribeState } from './context';
import { MesubDialog, type DialogScreen } from './dialog';
import { MesubClientError } from './errors';
import { Manage } from './manage';
import {
    briefPrice,
    cadence,
    chargedOnce,
    END_MARGIN_MS,
    fit,
    moment,
    noChargeAt,
    planEnd,
    manageLink,
    planUsd,
    shortAddress,
    termsCancelUrl,
    termsEndsOthers,
    termsFacts,
    termsSingleCharge,
    tokenFeeOf,
} from './format';
import {
    Explorer,
    failureScreen,
    Hero,
    Merchant,
    Price,
    signedOutScreen,
    walletScreen,
    type Failure,
    type WalletView,
} from './screens';
import {
    anothers,
    dropSend,
    heldSend,
    keepSend,
    maySend,
    placeOf,
    replayed,
    sendSaid,
    type Sent,
} from './sends';
import {
    checkoutRefusal,
    checkoutWords,
    NO_CHARGE,
    noChargeOf,
    firstChargeAt,
    nextChargeAt,
    resumable,
    termsCadence,
    TRIAL,
    trialDays,
    type NoCharge,
} from './trial';
import type { MesubPlan, MesubSubscription, PreparedSubscription, Settled } from './types';
import {
    connectAccounts,
    rememberWallet,
    signOnly,
    signText,
    WalletError,
    type Signer,
    type SolanaChain,
} from './wallet';

export interface CheckoutProps {
    plan: string;
    onClose(): void;
    // Each state reached, for the button underneath.
    onState(state: SubscribeState): void;
    onSubscribed(subscription: MesubSubscription, signature: string | null): void;
    // An old subscription was resumed or closed from here: the lists read again.
    onChanged?: (() => void) | undefined;
}

/** The customer's own cancelled subscription that blocks this one, and what frees the way. */
interface WayOut {
    id: string;
    action: 'resume' | 'close';
}

/** A 409 `subscription_cancelled`, with the way out its body names. */
interface Blocked {
    signer: Signer;
    error: MesubClientError;
    way: WayOut;
}

type PlanState =
    { name: 'loading' } | { name: 'loaded'; plan: MesubPlan } | { name: 'failed'; error: unknown };

/** Where the checkout is. Everything after the wallet carries who signs. */
type View =
    | { name: 'plan' }
    // Asking whose the send without an outcome is, before anything of it is shown.
    | { name: 'reopening' }
    | { name: 'wallet'; pick: WalletView }
    | { name: 'preparing'; signer: Signer }
    | { name: 'review'; signer: Signer; prepared: PreparedSubscription; notice: string | null }
    | {
          name: 'signing';
          signer: Signer;
          // `fresh`: the terms are signed, the transaction to sign is being built.
          what: 'terms' | 'fresh' | 'transaction';
          single: boolean;
          // The days of the free trial the terms give, 0 for none.
          trial: number;
          // Set when they pay nothing before a date, trial aside.
          noCharge: NoCharge | null;
          notice: string | null;
      }
    | { name: 'submitting'; signature: string | null; notice?: string }
    | {
          name: 'subscribed';
          // The icon is the wallet's, unknown once the page was reloaded.
          payer: { address: string; icon: string | null };
          subscription: MesubSubscription;
          signature: string | null;
          cancelUrl: string | null;
          single: boolean;
          trial: number;
          noCharge: NoCharge | null;
      }
    | {
          name: 'failed';
          failure: Failure;
          signer: Signer | null;
          signature: string | null;
          // The days of the trial of what was submitted, 0 for none.
          trial: number;
          noCharge: NoCharge | null;
          // Resuming or closing the one that blocks failed: Try again does that again.
          blocked?: Blocked;
      }
    | ({ name: 'blocked' } & Blocked)
    // Reading the subscription that blocks, then resuming or closing it as the manage dialog does.
    | ({ name: 'finding' } & Blocked)
    | ({ name: 'managing'; subscription: MesubSubscription } & Blocked)
    | { name: 'signed-out' };

const SAFE = 'Nothing was charged.';
/** Said once a send has no outcome: the session does not say what became of it. */
const SIGN_IN_ELSEWHERE =
    'You are not signed in on this site any more. Sign in in another tab, then check again.';
/** The `reason_code`s of a transaction that did land: never tried again from here. */
const LANDED = [
    'earlier_subscription_running',
    'subscription_remade',
    'subscription_mismatch',
    'dev_not_running',
];
/** The `reason_code`s of a send Mesub has not settled yet. */
const OPEN = ['nothing_landed', 'trial_unverified'];
/**
 * The `reason_code`s that end a send. With any other, one Mesub added since included, a
 * subscription still pending is checked again: it may be on chain already.
 */
const SETTLED = ['transaction_expired', 'transaction_failed', 'not_our_transaction', ...LANDED];
const FRESH_TERMS = 'The terms had expired. These are fresh: check them again.';
const EXPIRED =
    'The transaction expired before it was sent. Nothing was charged: approve this one.';
const EXPIRED_TERMS =
    'The transaction expired before it was sent, and its terms with it. Nothing was charged: check these.';
/** The same once it was sent: Mesub did not find it on Solana, which a node behind says too. */
const NOT_LANDED = 'The transaction expired before it landed: approve this one.';
const NOT_LANDED_TERMS =
    'The transaction expired before it landed, and its terms with it: check these.';
const CLOSED = 'Your old subscription is closed. Check the terms, then subscribe.';

const STATES: Partial<Record<View['name'], SubscribeState>> = {
    signing: 'signing',
    submitting: 'confirming',
    subscribed: 'subscribed',
};

/** The longest Mesub's busy wait at submit is waited out on its own, in seconds: it asks 2. */
const BUSY_WAIT_MAX_S = 10;

const seconds = (n: number) => `${n} ${n === 1 ? 'second' : 'seconds'}`;

/** A few seconds: what a request to the server and its answer take, at worst. */
const MARGIN_MS = 5_000;

/** Past `expires_at`, or within a few seconds of it: not worth asking the wallet. */
function expired(prepared: PreparedSubscription): boolean {
    const until = termsDeadlineOf(prepared);
    return until !== null && until - Date.now() < MARGIN_MS;
}

/**
 * Its transaction dies before Mesub could send it, by `transaction_expires_at`:
 * one signed then is replaced rather than submitted dead. False from a server
 * that does not say: the submit's `transaction_expired` still catches it.
 */
function dying(prepared: PreparedSubscription): boolean {
    const until = deadlineOf(prepared);
    return until !== null && until - Date.now() < MARGIN_MS;
}

/**
 * Whether this is one charge and no more. What the subscriber signs says it
 * once it exists; before, and for terms that name no amount, the plan's end
 * against its period does.
 */
function singleCharge(
    plan: MesubPlan,
    trial: number,
    terms?: string,
    noCharge: NoCharge | null = null,
): boolean {
    // None to come reads as one does: nothing after it, and access to the plan's end.
    if (noCharge) return noCharge.planEnds !== null;
    return (
        (terms === undefined ? null : termsSingleCharge(terms)) ??
        chargedOnce(plan, Date.now(), trial)
    );
}

const messageOf = (error: unknown) =>
    error instanceof MesubClientError ? error.message : 'Something went wrong.';

/**
 * The way out of a 409 `subscription_cancelled`, from the fields Mesub adds to
 * it: resume it while it runs, or close it now. Null when the body names none
 * (another customer's, closable only later, or a server that predates them).
 */
function wayOut(error: unknown): WayOut | null {
    if (!(error instanceof MesubClientError)) return null;
    if (error.status !== 409 || error.code !== 'subscription_cancelled') return null;
    const { subscription_id: id, can_resume: resume, closable_from: from } = error.details;
    if (typeof id !== 'string' || id === '' || typeof resume !== 'boolean') return null;
    if (resume) return { id, action: 'resume' };
    return from === null ? { id, action: 'close' } : null;
}

/**
 * Whether that subscription is the cancelled one the way out names. One past its
 * end reads `ended` with `end_reason: 'cancelled'`: only closable, and only when
 * Mesub does not say otherwise.
 */
function cancelledFor(action: WayOut['action'], subscription: MesubSubscription): boolean {
    if (action === 'resume') {
        return subscription.status === 'cancelled' && resumable(subscription);
    }
    if (subscription.closable === false) return false;
    return (
        subscription.status === 'cancelled' ||
        (subscription.status === 'ended' && subscription.end_reason === 'cancelled')
    );
}

/**
 * Resuming or closing the one that blocks was refused, or never answered: its
 * own words. Try again when it is only for now (no answer, too many requests,
 * any 5xx), else Close: a 4xx is a refusal.
 */
function notFreed(action: WayOut['action'], error: unknown): Failure {
    const base = { step: 'review', moved: 'safe', icon: 'merchant' } as const;
    if (unreachable(error)) {
        return { ...base, title: 'No answer', message: messageOf(error), action: 'retry' };
    }
    const busy = busyFor(error);
    if (busy !== null) {
        return {
            ...base,
            title: 'Busy right now',
            message: `Too many requests at once. Try again in ${seconds(busy)}.`,
            action: 'retry',
        };
    }
    if (error instanceof MesubClientError && error.status === 429) {
        return {
            ...base,
            title: 'Too many requests',
            message: error.retryAfter ? `Try again in ${error.retryAfter} seconds.` : error.message,
            action: 'retry',
        };
    }
    const status = error instanceof MesubClientError ? error.status : null;
    // A 502 from the merchant's route when Mesub did not answer, a 503, a 500: only for now.
    const again =
        (status !== null && status >= 500) ||
        (error instanceof MesubClientError && error.details.retryable === true);
    return {
        ...base,
        title: again ? `Could not ${action} it` : `Cannot ${action} it`,
        message: messageOf(error),
        action: again ? 'retry' : 'close',
    };
}

/**
 * Refused because of a subscription that may be this customer's own, made and paid before
 * (Mesub-io/backend#938): not proven yet, standing on Solana, settled since this checkout was
 * made, or running. Mesub's words are said alone. Over all but the last, another wallet would
 * pay a second time.
 */
const PAID_BEFORE = [
    'network_unavailable',
    'transaction_refused',
    'not_awaiting_signature',
    'already_subscribed',
];

/** What such a refusal says of the money: nothing. Any other one took nothing. */
const moneyOf = (code: string | null) =>
    code !== null && PAID_BEFORE.includes(code)
        ? { moved: null, back: code === 'already_subscribed' }
        : { moved: 'safe' as const };

/** `POST /subscriptions` refused, or never answered: nothing was signed yet. */
function notPrepared(error: unknown, merchant: string): Failure {
    const code = error instanceof MesubClientError ? error.code : null;
    const base = { step: 'review', ...moneyOf(code), icon: 'merchant' } as const;
    if (unreachable(error)) {
        return { ...base, title: 'No answer', message: messageOf(error), action: 'retry' };
    }
    const refusal = checkoutRefusal(code, merchant);
    if (refusal) {
        const { title, message, broken } = refusal;
        // The subscriber's words name no package to update: the developer reads it here.
        if (broken) console.error('[@mesub/react]', error);
        return { ...base, title, message, action: 'close' };
    }
    const status = error instanceof MesubClientError ? error.status : null;
    if (status === 403) {
        return { ...base, title: 'Wrong wallet', message: messageOf(error), action: 'wallet' };
    }
    if (status === 404) {
        // The checkout itself is gone, not the plan: another one can be made.
        return error instanceof MesubClientError && error.code === 'subscription_not_found'
            ? { ...base, title: 'Could not subscribe', message: messageOf(error), action: 'retry' }
            : { ...base, title: 'Plan not found', message: messageOf(error), action: 'close' };
    }
    // A return asked while its billing period turns: a wait, not a no.
    if (error instanceof MesubClientError && error.code === 'comeback_period_rolling') {
        return {
            ...base,
            title: 'Almost there',
            message: error.retryAfter
                ? `Your billing period is turning over. Try again in ${error.retryAfter} seconds.`
                : messageOf(error),
            action: 'retry',
        };
    }
    // A payment of theirs for this plan is still landing, or did: no promise on the money.
    if (code === 'comeback_in_flight' || code === 'comeback_landed') {
        return {
            ...base,
            title: 'Still confirming',
            message: messageOf(error),
            moved: null,
            action: code === 'comeback_landed' ? 'close' : 'retry',
        };
    }
    // Mesub's own refusal (already subscribed, plan closed): its words, as written.
    if (status === 409) {
        return { ...base, title: 'Cannot subscribe', message: messageOf(error), action: 'close' };
    }
    const busy = busyFor(error);
    if (busy !== null) {
        return {
            ...base,
            title: 'Busy right now',
            message: `Too many requests at once. Try again in ${seconds(busy)}.`,
            action: 'retry',
        };
    }
    if (status === 429) {
        const wait = error instanceof MesubClientError ? error.retryAfter : null;
        return {
            ...base,
            title: 'Too many requests',
            message: wait ? `Try again in ${wait} seconds.` : messageOf(error),
            action: 'retry',
        };
    }
    return { ...base, title: 'Could not subscribe', message: messageOf(error), action: 'retry' };
}

/**
 * The window `useSubscribe` opens: the plan, a wallet, what it costs, the two
 * signatures, then Mesub sends. One dialog from the click to "Done".
 */
export function Checkout({ plan: slug, onClose, onState, onSubscribed, onChanged }: CheckoutProps) {
    const { api, live, chain, endpoint, manageUrl, openInWalletUrl } = useMesubInternal();
    const wallets = useWallets();
    const titleId = useId();

    const [loaded, setLoaded] = useState<PlanState>({ name: 'loading' });
    const [view, setViewState] = useState<View>({ name: 'plan' });
    const [checking, setChecking] = useState(false);

    const alive = useRef(true);
    // Bumped by each step taken: a late answer from the one before is dropped.
    const attempt = useRef(0);
    // The view as of now, not as of the last render: what a double click is checked against.
    const shown = useRef<View>(view);
    const checkingNow = useRef(false);
    // What was handed to submit: "Check again" sends exactly that, never a new payment.
    const sent = useRef<Sent | null>(null);
    // Its outcome outlives this window: kept under the plan until it is known.
    const place = placeOf(endpoint, slug);
    const self = useRef({});
    // Transactions that expired at submit, in a row: the first is replaced, the second stops.
    const expiries = useRef(0);
    // Mesub said that a transaction it sent never landed: a node behind says so of one that did.
    const sentOnce = useRef(false);
    // Fresh terms read as expired: this clock is ahead. Mesub alone judges them then, as it does anyway.
    const wrongClock = useRef(false);
    const latest = useRef({ onState, onSubscribed, onChanged });
    latest.current = { onState, onSubscribed, onChanged };

    function setView(next: View) {
        shown.current = next;
        setViewState(next);
        latest.current.onState(STATES[next.name] ?? 'open');
    }

    function begin() {
        const id = ++attempt.current;
        return () => alive.current && id === attempt.current;
    }

    function loadPlan() {
        setLoaded({ name: 'loading' });
        api.plan(slug).then(
            (served) => alive.current && setLoaded({ name: 'loaded', plan: served }),
            (error: unknown) => alive.current && setLoaded({ name: 'failed', error }),
        );
    }

    useEffect(() => {
        alive.current = true;
        latest.current.onState('open');
        loadPlan();
        // The last send of this plan has no outcome yet: known first, nothing new is signed before.
        const before = heldSend(place);
        if (before) void reopen(before);
        return () => {
            alive.current = false;
        };
        // Once per opening: the provider mounts a new Checkout each time.
    }, []);

    function fail(
        failure: Failure,
        signer: Signer | null,
        signature: string | null = null,
        blocked?: Blocked,
        of?: Sent,
    ) {
        setView({
            name: 'failed',
            // Nothing is promised on the money any more, nor another wallet offered.
            failure:
                sentOnce.current && failure.moved === 'safe'
                    ? { ...failure, moved: null }
                    : failure,
            signer,
            signature,
            trial: of?.trial ?? 0,
            noCharge: of?.noCharge ?? null,
            ...(blocked && { blocked }),
        });
    }

    /**
     * Opened on a send without an outcome. Another customer may have signed in on this tab since:
     * the subscription is read first, and what is not theirs is neither shown nor in their way.
     * It stays kept for the one who made it.
     */
    async function reopen(before: Sent) {
        const current = begin();
        // This window speaks for it from now on, whatever comes while it reads.
        before.owner = self.current;
        before.lost = true;
        before.theirs = false;
        setView({ name: 'reopening' });
        const whose = await whoseIs(before, api);
        // Another window speaks for it since, or this one began something else.
        if (before.owner !== self.current || (alive.current && !current())) return;
        if (whose === 'another') {
            if (current()) toPlan();
            return;
        }
        before.theirs = whose === 'theirs';
        sent.current = before;
        // Still on its way: the same answer is waited for, and told even once closed. Else sent
        // again on a click only.
        if (before.answer) void submit();
        else if (current())
            pending(
                before,
                'Still confirming',
                checkoutWords(before.trial, before.noCharge).before,
            );
    }

    /** Whose a send is, by what the one signed in now can read. */
    const whoseIs = (held: Sent, asked: MesubApi) =>
        asked.subscription(held.id).then(
            () => 'theirs' as const,
            (error: unknown) => (anothers(error) ? 'another' : 'unknown'),
        );

    /**
     * Whether an answer may be shown and told, when somebody else may have signed in since it was
     * asked for: asked of the session on screen now. Without proof, it stays kept, to be checked.
     */
    async function provenTheirs(handed: Sent, current: () => boolean) {
        const asked = live.current;
        // The page that held it is gone, for another customer's maybe.
        if (!asked) return false;
        let read = await whoseIs(handed, asked);
        // Somebody signed in while it was asked: asked of them. Once, as a `fetch` written in place
        // changes at each render, and a page that keeps drawing would never get its answer.
        const since = live.current;
        if (since && since !== asked) read = await whoseIs(handed, since);
        if (handed.owner !== self.current) return false;
        const whose = live.current ? read : 'unknown';
        handed.theirs = whose === 'theirs';
        if (whose === 'another' && current()) toPlan();
        if (whose === 'unknown' && current()) {
            pending(
                handed,
                'Still confirming',
                checkoutWords(handed.trial, handed.noCharge).before,
            );
        }
        return handed.theirs;
    }

    /** It may still land, or did: checked again, never replaced nor paid from another wallet. */
    function pending(held: Sent, title: string, message: string) {
        held.lost = true;
        keepSend(place, held);
        fail(
            {
                step: 'confirming',
                title,
                message,
                moved: 'pending',
                action: 'check',
                icon: 'merchant',
            },
            held.signer,
            linkOf(held),
            undefined,
            held,
        );
    }

    /** The transaction to link to, once it is known to be of who looks at it. */
    const linkOf = (held: Sent) => (held.theirs ? held.signature : null);

    /** Whom to contact: the plan's own project, once it is read. */
    const merchantName = () =>
        loaded.name === 'loaded' ? loaded.plan.project_name : 'the merchant';

    // The server refused to build anything: nothing was paid, whatever was signed.
    function refused(error: unknown, signer: Signer) {
        const way = wayOut(error);
        if (signedOut(error)) setView({ name: 'signed-out' });
        else if (way && error instanceof MesubClientError) {
            setView({ name: 'blocked', signer, error, way });
        } else fail(notPrepared(error, merchantName()), signer);
    }

    /**
     * Resuming or closing it failed: that refusal's own words. Without one, the
     * first refusal's words and Close, as when no way out is named. Nothing was signed.
     */
    function stuck({ signer, error, way }: Blocked, failed?: unknown) {
        attempt.current++;
        if (failed === undefined) fail(notPrepared(error, merchantName()), signer);
        else fail(notFreed(way.action, failed), signer, null, { signer, error, way });
    }

    /** "Resume it" or "Close it and subscribe": the subscription, then the manage dialog's steps. */
    async function free(blocked: Blocked) {
        const now = shown.current;
        if (now.name !== 'blocked' && !(now.name === 'failed' && now.blocked)) return;
        const current = begin();
        setView({ ...blocked, name: 'finding' });
        let subscription;
        try {
            ({ subscription } = await api.subscription(blocked.way.id));
        } catch (error) {
            if (!current()) return;
            if (signedOut(error)) setView({ name: 'signed-out' });
            else stuck(blocked, error);
            return;
        }
        if (!current()) return;
        // Only the signer's own cancelled subscription to this plan: anything else is not offered.
        if (
            subscription?.id !== blocked.way.id ||
            subscription.plan !== slug ||
            !cancelledFor(blocked.way.action, subscription) ||
            subscription.wallet !== blocked.signer.account.address
        ) {
            stuck(blocked);
            return;
        }
        setView({ ...blocked, name: 'managing', subscription });
    }

    // Closed: back to the review, with fresh terms. The new subscription is never signed for them.
    function closed(signer: Signer) {
        void prepare(signer, CLOSED);
    }

    function notSigned(signer: Signer, title: string, error: unknown) {
        fail(
            {
                step: 'approve',
                title,
                message:
                    error instanceof WalletError
                        ? error.message
                        : `${signer.wallet.name} did not sign.`,
                moved: 'safe',
                action: 'retry',
                icon: 'wallet',
            },
            signer,
        );
    }

    async function prepare(signer: Signer, notice: string | null = null) {
        const current = begin();
        expiries.current = 0;
        setView({ name: 'preparing', signer });
        try {
            const prepared = await api.prepare(slug, signer.account.address);
            if (notice === FRESH_TERMS && expired(prepared)) wrongClock.current = true;
            if (current()) setView({ name: 'review', signer, prepared, notice });
        } catch (error) {
            if (current()) refused(error, signer);
        }
    }

    /** A fresh transaction for that checkout. Null from a server whose routes predate it. */
    async function fresh(id: string): Promise<PreparedSubscription | null> {
        try {
            return await api.transaction(id);
        } catch (error) {
            if (routeMissing(error)) return null;
            throw error;
        }
    }

    async function pick(wallet: UiWallet) {
        // A second click on the row: the first one is already asking the wallet.
        if (shown.current.name !== 'wallet' || shown.current.pick.name === 'waiting') return;
        const current = begin();
        const refused = (message: string) =>
            current() && setView({ name: 'wallet', pick: { name: 'rejected', wallet, message } });
        setView({ name: 'wallet', pick: { name: 'waiting', wallet } });

        let account;
        try {
            [account] = await connectAccounts(wallet);
        } catch (refusal) {
            refused(
                `${wallet.name} said: ${refusal instanceof Error ? refusal.message : 'it did not connect.'}`,
            );
            return;
        }
        if (!current()) return;
        if (!account) {
            refused(`${wallet.name} shared no Solana account.`);
            return;
        }
        rememberWallet(wallet.name);
        await prepare({ wallet, account });
    }

    async function sign(signer: Signer, prepared: PreparedSubscription, plan: MesubPlan) {
        // A second click finds the review gone: nothing is prepared or signed twice.
        if (shown.current.name !== 'review' || shown.current.prepared !== prepared) return;
        const trial = trialDays(prepared);
        const noCharge = noChargeOf(prepared, plan);
        const single = singleCharge(plan, trial, prepared.terms.message, noCharge);
        const current = begin();
        // Never sign stale terms: ask the server again, and show what it answers.
        if (!wrongClock.current && expired(prepared)) {
            await prepare(signer, FRESH_TERMS);
            return;
        }

        setView({ name: 'signing', signer, what: 'terms', single, trial, noCharge, notice: null });
        let termsSignature;
        try {
            termsSignature = await signText(signer, prepared.terms.message);
        } catch (error) {
            if (current()) notSigned(signer, 'Terms not signed', error);
            return;
        }
        if (!current()) return;
        // The wallet's window stayed open past the terms' life.
        if (!wrongClock.current && expired(prepared)) {
            await prepare(signer, FRESH_TERMS);
            return;
        }

        // A transaction lives 150 blocks from when it is built: built now, not while the terms were read.
        setView({ name: 'signing', signer, what: 'fresh', single, trial, noCharge, notice: null });
        let latest;
        try {
            // An older server has no such route: the transaction held is signed.
            latest = (await fresh(prepared.subscription.id)) ?? prepared;
        } catch (error) {
            if (current()) refused(error, signer);
            return;
        }
        if (!current()) return;
        // It names other terms than the ones just signed: shown, then signed again.
        if (latest.terms.message !== prepared.terms.message) {
            setView({ name: 'review', signer, prepared: latest, notice: FRESH_TERMS });
            return;
        }
        await pay(signer, latest, termsSignature, { single, trial, noCharge }, null);
    }

    /** Has the transaction signed, and submits it with the terms signature held. */
    async function pay(
        signer: Signer,
        held: PreparedSubscription,
        termsSignature: string,
        signedFor: Pick<Sent, 'single' | 'trial'> & { noCharge: NoCharge | null },
        notice: string | null,
    ) {
        const current = begin();
        setView({ name: 'signing', signer, what: 'transaction', ...signedFor, notice });
        let signed;
        try {
            // Signed, not sent: Mesub co-signs and sends it.
            signed = await signOnly(signer, chain, held.transaction);
        } catch (error) {
            if (current()) notSigned(signer, 'Transaction not signed', error);
            return;
        }
        if (!current()) return;

        sent.current = {
            id: held.subscription.id,
            signed: { transaction: signed.transaction, terms_signature: termsSignature },
            signer,
            payer: signer.account.address,
            signature: signed.signature,
            cancelUrl: termsCancelUrl(held.terms.message),
            ...signedFor,
            terms: held.terms.message,
            asked: Date.now(),
            lost: false,
            answer: null,
            by: null,
            owner: null,
            told: false,
            theirs: true,
            stored: false,
        };
        // The wallet's window stayed open past the transaction's life: replaced, never sent dead.
        // Once: when this clock calls the next one dead too, the clock may be wrong. Mesub says it.
        if (expiries.current === 0 && dying(held)) {
            await renew(sent.current, current);
            return;
        }
        await submit();
    }

    // Its blockhash died before Mesub sent it: a new transaction for the same subscription, never a new one.
    async function renew(handed: Sent, current: () => boolean) {
        const { id, signer, single, trial, noCharge = null } = handed;
        const [notice, noticeTerms, when] = sentOnce.current
            ? [NOT_LANDED, NOT_LANDED_TERMS, 'before it landed']
            : [EXPIRED, EXPIRED_TERMS, 'before it could be sent'];
        const stop = (message: string) =>
            fail(
                {
                    step: 'confirming',
                    title: 'Transaction expired',
                    message,
                    moved: 'safe',
                    action: 'retry',
                    icon: 'merchant',
                },
                signer,
            );
        // The page was reloaded since: no wallet at hand to sign another one with.
        if (!signer) {
            stop(`The transaction expired ${when}.`);
            return;
        }
        if (++expiries.current > 1) {
            stop(`The transaction expired again ${when}. Try again in a moment.`);
            return;
        }

        setView({ name: 'signing', signer, what: 'fresh', single, trial, noCharge, notice });
        let latest;
        try {
            latest = await fresh(id);
        } catch (error) {
            if (current()) refused(error, signer);
            return;
        }
        if (!current()) return;
        // An older server builds one with a new checkout only: asked for, not started here.
        if (!latest) {
            stop(`The transaction expired ${when}.`);
            return;
        }
        if (latest.terms.message !== handed.terms) {
            setView({ name: 'review', signer, prepared: latest, notice: noticeTerms });
            return;
        }
        const signedFor = { single, trial, noCharge };
        await pay(signer, latest, handed.signed.terms_signature, signedFor, notice);
    }

    // Also "Check again": Mesub recognises what it already co-signed and answers from the chain.
    // `again`: sent once more on its own already, the next one is on a click.
    async function submit(again = false) {
        const handed = sent.current;
        if (!handed) return;
        const current = begin();
        // The last window opened speaks for it, closed or not: an earlier one says nothing more.
        handed.owner = self.current;
        if (!handed.answer) handed.asked = Date.now();
        // Kept before it leaves: whatever happens to this window, it may be paid.
        keepSend(place, handed);
        setView({ name: 'submitting', signature: linkOf(handed) });
        const joined = handed.answer !== null;
        // The window that asked is still up, on the same session: nobody else can have signed in.
        const unproven = () =>
            !alive.current || handed.by !== live.current || (joined && !handed.theirs);
        let settled;
        try {
            if (!handed.answer) handed.by = api;
            handed.answer ??= api.submit(handed.id, handed.signed).finally(() => {
                handed.answer = null;
            });
            settled = await handed.answer;
        } catch (error) {
            // Maybe the word on a second send of the merchant's server, the first left unanswered.
            if (replayed(handed)) handed.lost = true;
            if (handed.owner !== self.current) return;
            if (unproven() && !(await provenTheirs(handed, current))) return;
            await unanswered(handed, error, current, again);
            return;
        }
        if (handed.owner !== self.current) return;
        if (unproven() && !(await provenTheirs(handed, current))) return;
        // Asked for by who is signed in now: the merchant’s server answers a 404 to anybody else.
        handed.theirs = true;
        await answered(handed, settled, current);
    }

    /** Mesub said what became of it. */
    async function answered(handed: Sent, settled: Settled, current: () => boolean) {
        const words = checkoutWords(handed.trial, handed.noCharge);
        const { reason, reason_code: code, subscription } = settled;
        if (!reason) {
            made(handed, subscription, current);
            return;
        }
        // Not settled yet: the same transaction may still land, or did, so it is checked, not
        // replaced. So is a reason with no code, after a send that got no answer.
        const open = code
            ? OPEN.includes(code) ||
              (!SETTLED.includes(code) && sendSaid(subscription.status) === 'unknown')
            : handed.lost;
        if (open) {
            handed.lost = true;
            keepSend(place, handed);
            if (current()) {
                const { notLanded, unverified, noAnswer } = words;
                pending(
                    handed,
                    'Still confirming',
                    code === 'nothing_landed'
                        ? notLanded
                        : code === 'trial_unverified'
                          ? unverified
                          : noAnswer,
                );
            }
            return;
        }
        dropSend(place, handed);
        if (!current()) return;
        // Not a failed payment: its blockhash ran out before it landed, and it never will.
        if (code === 'transaction_expired') {
            sentOnce.current = true;
            await renew(handed, current);
            return;
        }
        if (code && LANDED.includes(code)) {
            odd(handed, reason);
            return;
        }
        fail(
            {
                step: 'confirming',
                title: words.failed,
                message: reason,
                // Only a failure on chain is known to take nothing. Another code says what it says.
                moved: !code || code === 'transaction_failed' ? 'safe' : null,
                action: 'retry',
                icon: 'merchant',
            },
            handed.signer,
        );
    }

    /** Something landed, and not what was asked for: no promise on the money, nor another try. */
    function odd(handed: Sent, said: string) {
        const words = checkoutWords(handed.trial, handed.noCharge);
        fail(
            {
                step: 'confirming',
                title: words.odd,
                message: `${said} ${words.contact(merchantName())}`,
                moved: null,
                action: 'close',
                icon: 'merchant',
            },
            handed.signer,
        );
    }

    /** Made, and read when it gives no access: over since, or its next payment late. */
    function noAccess(handed: Sent, { status }: MesubSubscription) {
        const running = ['active', 'trialing', 'unpaid'].includes(status);
        fail(
            {
                step: 'confirming',
                title: running
                    ? 'This subscription gives no access'
                    : 'This subscription has ended',
                message: running
                    ? 'This subscription was made, but it gives no access right now.'
                    : 'This subscription was made, and has ended since.',
                moved: null,
                action: 'close',
                icon: 'merchant',
            },
            handed.signer,
        );
    }

    /** The subscription exists: shown first, then told, even once closed. */
    function made(handed: Sent, served: MesubSubscription, current: () => boolean) {
        dropSend(place, handed);
        const { noCharge = null } = handed;
        // Its status does not tell whether it paid: said to the page that is told of it.
        const subscription = noCharge ? { ...served, no_charge_until: noCharge.until } : served;
        // Known long after, maybe: one that gives no access is not told as a new subscription.
        if (subscription.access === false) {
            if (current()) noAccess(handed, subscription);
            latest.current.onChanged?.();
            return;
        }
        if (current()) {
            setView({
                name: 'subscribed',
                payer: { address: handed.payer, icon: handed.signer?.wallet.icon ?? null },
                subscription,
                signature: handed.signature,
                cancelUrl: handed.cancelUrl,
                single: handed.single,
                trial: handed.trial,
                noCharge,
            });
        }
        if (handed.told) return;
        handed.told = true;
        try {
            latest.current.onSubscribed(subscription, handed.signature);
        } catch (error) {
            // The page's own, and only about the page: it reaches its console, not the payment.
            setTimeout(() => {
                throw error;
            });
        }
    }

    /** The submit was refused, or got no answer that says what became of the transaction. */
    async function unanswered(
        handed: Sent,
        error: unknown,
        current: () => boolean,
        again: boolean,
    ) {
        const words = checkoutWords(handed.trial, handed.noCharge);
        const code = error instanceof MesubClientError ? error.code : null;
        if (code === 'transaction_expired' && !handed.lost) {
            dropSend(place, handed);
            if (current()) await renew(handed, current);
            return;
        }
        // After a send that got no answer, that one may have landed just in time. Asked once more:
        // whichever Mesub co-signed, it then answers from the chain.
        if (code === 'transaction_expired' && !again && current()) {
            await submit(true);
            return;
        }
        // Too many submits at once (Mesub-io/backend#505): the same bytes, once more after the
        // wait, as "Check again" sends them. Never a new signature nor a new transaction.
        const busy = busyFor(error);
        if (busy !== null) {
            // The server's own replays may have lost a send before: no way to a second payment.
            handed.lost = true;
            keepSend(place, handed);
            if (!current()) return;
            if (!again && busy <= BUSY_WAIT_MAX_S) {
                setView({
                    name: 'submitting',
                    signature: linkOf(handed),
                    notice: `Busy right now: sending again in ${seconds(busy)}.`,
                });
                await new Promise((resolve) => setTimeout(resolve, busy * 1000));
                if (current()) await submit(true);
                return;
            }
            pending(handed, 'Busy right now', words.busy(seconds(busy)));
            return;
        }
        // The subscription moved on since: read, it says whether this made it.
        if (code === 'not_awaiting_signature') {
            handed.lost = true;
            keepSend(place, handed);
            const row = await api.subscription(handed.id).then(
                (detail) => detail.subscription,
                () => null,
            );
            const said = row?.id === handed.id ? sendSaid(row.status) : 'unknown';
            if (said === 'made') {
                made(handed, row!, current);
                return;
            }
            if (said !== 'unknown') dropSend(place, handed);
            if (!current()) return;
            if (said === 'failed') odd(handed, 'Mesub could not set up this subscription.');
            else if (said === 'unknown') pending(handed, 'Still confirming', words.noAnswer);
            else {
                fail(
                    {
                        step: 'confirming',
                        title: 'Could not subscribe',
                        message: 'This checkout expired. Try again for a new one.',
                        moved: 'safe',
                        action: 'retry',
                        icon: 'merchant',
                    },
                    handed.signer,
                );
            }
            return;
        }
        // Somebody else signed in on this tab since. Kept for the one who made it; opened again,
        // the window starts from the plan.
        if (handed.lost && anothers(error)) {
            handed.theirs = false;
            keepSend(place, handed);
            if (current()) {
                fail(
                    {
                        step: 'confirming',
                        title: 'Made from another account',
                        message:
                            'This checkout was made from another account on this site. Sign in with that account to check it.',
                        moved: null,
                        action: 'close',
                        icon: 'merchant',
                    },
                    null,
                );
            }
            return;
        }
        // No word on what became of it: Mesub may have sent it.
        if (maySend(error, handed)) {
            handed.lost = true;
            keepSend(place, handed);
            if (current()) {
                pending(
                    handed,
                    'Still confirming',
                    signedOut(error) ? SIGN_IN_ELSEWHERE : words.noAnswer,
                );
            }
            return;
        }
        // A refusal: Mesub sent nothing.
        dropSend(place, handed);
        if (!current()) return;
        if (signedOut(error)) {
            setView({ name: 'signed-out' });
            return;
        }
        fail(
            {
                step: 'confirming',
                title: 'Could not subscribe',
                message: checkoutRefusal(code, merchantName())?.message ?? messageOf(error),
                // Subscribed from another tab or device since the review.
                ...(code === 'already_subscribed' ? moneyOf(code) : { moved: 'safe' }),
                action: 'retry',
                icon: 'merchant',
            },
            handed.signer,
        );
    }

    async function checkAgain() {
        if (checkingNow.current) return;
        checkingNow.current = true;
        setChecking(true);
        try {
            await submit();
        } finally {
            checkingNow.current = false;
            if (alive.current) setChecking(false);
        }
    }

    function toWallets() {
        attempt.current++;
        // A check left waiting on a wallet that never answered is over with its screen.
        checkingNow.current = false;
        setChecking(false);
        setView({ name: 'wallet', pick: { name: 'list' } });
    }

    function toPlan() {
        attempt.current++;
        setView({ name: 'plan' });
    }

    function act(action: Failure['action'], signer: Signer | null) {
        const now = shown.current;
        if (action === 'close') onClose();
        else if (action === 'retry' && now.name === 'failed' && now.blocked) void free(now.blocked);
        else if (action === 'check') void checkAgain();
        else if (action === 'wallet' || !signer) toWallets();
        // Again from the server: a fresh transaction, and the review of what it costs.
        else void prepare(signer);
    }

    if (view.name === 'managing') {
        const blocked = view;
        // The manage dialog's own steps and words: one approval in the wallet that pays it.
        return (
            <Manage
                subscription={view.subscription}
                action={view.way.action}
                onClose={onClose}
                onChanged={() => latest.current.onChanged?.()}
                onRefused={(error) => stuck(blocked, error)}
                onDone={view.way.action === 'close' ? () => closed(blocked.signer) : undefined}
                onSubscribe={() => void prepare(blocked.signer)}
            />
        );
    }

    let screen: DialogScreen;
    if (view.name === 'signed-out') {
        screen = signedOutScreen({
            titleId,
            step: 'review',
            message:
                'You are not signed in on this site. Sign in here first, then subscribe again.',
            safe: SAFE,
            onClose,
        });
    } else if (loaded.name === 'loading' || view.name === 'reopening') {
        screen = loadingScreen(titleId);
    } else if (loaded.name === 'failed') {
        // Taken down since, maybe: what became of a send does not hang on it.
        screen =
            outcomeScreen({
                view,
                titleId,
                logo: null,
                chain,
                checking,
                onAct: act,
                onClose,
            }) ?? planFailedScreen(loaded.error, titleId, loadPlan, onClose);
    } else if (view.name === 'wallet') {
        screen = walletScreen({
            titleId,
            view: view.pick,
            wallets,
            purpose: 'subscribe',
            lead: 'It pays the subscription. Nothing is signed yet.',
            openInWalletUrl,
            setView: (pickView) => {
                attempt.current++;
                setView({ name: 'wallet', pick: pickView });
            },
            pick: (wallet) => void pick(wallet),
            onBack: toPlan,
        });
    } else {
        screen = stageScreen({
            view,
            plan: loaded.plan,
            chain,
            manageUrl,
            titleId,
            checking,
            onContinue: toWallets,
            onSign: (signer, prepared) => void sign(signer, prepared, loaded.plan),
            onAct: act,
            onFree: (blocked) => void free(blocked),
            onWallets: toWallets,
            onClose,
        });
    }

    return <MesubDialog screen={screen} titleId={titleId} onClose={onClose} />;
}

function loadingScreen(titleId: string): DialogScreen {
    return {
        step: 'plan',
        view: 'plan-loading',
        body: (
            <>
                <Hero kind="wait" />
                <h2 id={titleId}>Subscribe</h2>
                <p data-mesub-notice="" role="status" aria-busy="true">
                    Loading the plan
                </p>
            </>
        ),
    };
}

/**
 * What became of what was sent, for as much as is known without the plan: on its way, failed or
 * in doubt, and made. Null on any other view.
 */
function outcomeScreen({
    view,
    titleId,
    logo,
    chain,
    checking,
    onAct,
    onBack,
    onClose,
}: {
    view: View;
    titleId: string;
    logo: string | null;
    chain: SolanaChain;
    checking: boolean;
    onAct(action: Failure['action'], signer: Signer | null): void;
    onBack?: (() => void) | undefined;
    onClose(): void;
}): DialogScreen | null {
    if (view.name === 'failed') {
        const { failure, signer } = view;
        return failureScreen({
            failure,
            titleId,
            icon: failure.icon === 'wallet' ? signer?.wallet.icon : logo,
            safe: SAFE,
            pending: checkoutWords(view.trial, view.noCharge).pending,
            signature: view.signature,
            chain,
            busy: checking,
            onAct: (action) => onAct(action, signer),
            onBack,
            backLabel: 'Use another wallet',
        });
    }
    if (view.name === 'submitting') {
        return {
            step: 'confirming',
            view: 'confirming',
            body: (
                <>
                    <Hero kind="wait" icon={logo} />
                    <h2 id={titleId}>Confirming on Solana</h2>
                    <p>This can take up to a minute.</p>
                    {view.notice ? (
                        <p data-mesub-notice="" role="status">
                            {view.notice}
                        </p>
                    ) : null}
                    {view.signature ? (
                        <Explorer
                            signature={view.signature}
                            chain={chain}
                            label="View transaction"
                        />
                    ) : null}
                </>
            ),
        };
    }
    if (view.name === 'subscribed') {
        const trialing = view.subscription.status === 'trialing';
        const words = checkoutWords(trialing ? 1 : 0, view.noCharge);
        return {
            step: 'subscribed',
            view: 'subscribed',
            body: (
                <>
                    <Hero kind="check" />
                    <h2 id={titleId}>{words.done}</h2>
                    {view.noCharge ? <p>{NO_CHARGE.note(view.noCharge)}</p> : null}
                    <button type="button" data-mesub-done="" onClick={onClose}>
                        Done
                    </button>
                </>
            ),
        };
    }
    return null;
}

/** The plan could not be read. */
function planFailedScreen(
    error: unknown,
    titleId: string,
    reload: () => void,
    close: () => void,
): DialogScreen {
    const silent = unreachable(error);
    const status = error instanceof MesubClientError ? error.status : null;
    // Only for now: a limit, or the server or Mesub down. Read again rather than called missing.
    const again = silent || status === 429 || (status !== null && status >= 500);
    return {
        step: 'plan',
        view: 'plan-failed',
        body: (
            <>
                <Hero kind="error" />
                <h2 id={titleId}>
                    {silent
                        ? 'No answer'
                        : status === 404
                          ? 'Plan not found'
                          : 'Could not read this plan'}
                </h2>
                <p role="alert" data-mesub-error="">
                    {error instanceof MesubClientError ? error.message : 'Something went wrong.'}
                </p>
                <p data-mesub-funds="safe">{SAFE}</p>
                {again ? (
                    <button type="button" data-mesub-submit="" onClick={reload}>
                        Try again
                    </button>
                ) : (
                    <button type="button" data-mesub-done="" onClick={close}>
                        Close
                    </button>
                )}
            </>
        ),
    };
}

function stageScreen(props: {
    view: Exclude<
        View,
        { name: 'wallet' } | { name: 'signed-out' } | { name: 'managing' } | { name: 'reopening' }
    >;
    plan: MesubPlan;
    chain: SolanaChain;
    manageUrl: string | null | undefined;
    titleId: string;
    checking: boolean;
    onContinue(): void;
    onSign(signer: Signer, prepared: PreparedSubscription): void;
    onAct(action: Failure['action'], signer: Signer | null): void;
    onFree(blocked: Blocked): void;
    onWallets(): void;
    onClose(): void;
}): DialogScreen {
    const { view, plan, chain, titleId } = props;
    // Short where it is read fast; the terms keep the exact amount.
    const { text: price, title: exact } = briefPrice(plan);
    // A plan with an end date stops charging there: said before anything is signed.
    const ends = planEnd(plan.ends_at);
    // The checkout's own trial once it is prepared, the plan's before: they can differ.
    const trial =
        view.name === 'review'
            ? trialDays(view.prepared)
            : view.name === 'signing' || view.name === 'subscribed' || view.name === 'failed'
              ? view.trial
              : trialDays(plan);
    // Once settled, Mesub's own answer wins: an `active` one was paid, a `trialing` one was not.
    const settled = view.name === 'subscribed' ? view.subscription.status : null;
    // A return that pays nothing is told as such, the end of a trial included.
    const noCharge =
        view.name === 'review'
            ? noChargeOf(view.prepared, plan)
            : view.name === 'signing' || view.name === 'subscribed'
              ? view.noCharge
              : null;
    const trialing = !noCharge && (settled === 'trialing' || (trial > 0 && settled !== 'active'));
    const words = checkoutWords(trialing ? Math.max(trial, 1) : 0, noCharge);
    // The terms once they are on screen or signed, the plan before.
    const single =
        view.name === 'review'
            ? singleCharge(plan, trial, view.prepared.terms.message, noCharge)
            : view.name === 'signing' || view.name === 'subscribed'
              ? view.single
              : singleCharge(plan, trial);
    const every = single
        ? 'once'
        : trialing || noCharge
          ? termsCadence(plan.period_hours)
          : cadence(plan.period_hours);
    const merchant = (
        <Merchant
            name={plan.project_name}
            logoUrl={plan.logo_url}
            testNetwork={plan.network !== 'mainnet-beta'}
        />
    );

    if (view.name === 'failed' || view.name === 'submitting') {
        return outcomeScreen({
            view,
            titleId,
            logo: plan.logo_url,
            chain,
            checking: props.checking,
            onAct: props.onAct,
            onBack: props.onWallets,
            onClose: props.onClose,
        })!;
    }

    if (view.name === 'blocked') {
        const resume = view.way.action === 'resume';
        return {
            step: 'review',
            view: `blocked-${view.way.action}`,
            onBack: props.onWallets,
            body: (
                <>
                    <Hero kind="error" icon={plan.logo_url} />
                    <h2 id={titleId}>
                        {resume ? 'Your subscription is cancelled' : 'Cannot subscribe'}
                    </h2>
                    <p role="alert" data-mesub-error="">
                        {view.error.message}
                    </p>
                    <p data-mesub-funds="safe">{SAFE}</p>
                    <p data-mesub-footnote="">
                        {resume
                            ? `One approval in ${view.signer.wallet.name} resumes it. It pays nothing but the network fee.`
                            : `One approval in ${view.signer.wallet.name} closes it, then you check the terms and subscribe.`}
                    </p>
                    <button
                        type="button"
                        data-mesub-submit=""
                        data-mesub-way={view.way.action}
                        onClick={() => props.onFree(view)}
                    >
                        {resume ? 'Resume it' : 'Close it and subscribe'}
                    </button>
                    <button type="button" data-mesub-cancel="" onClick={props.onClose}>
                        Close
                    </button>
                </>
            ),
        };
    }

    if (view.name === 'finding') {
        return {
            step: 'review',
            view: 'blocked-finding',
            onBack: props.onWallets,
            body: (
                <>
                    <Hero kind="wait" icon={plan.logo_url} />
                    <h2 id={titleId}>Finding your subscription</h2>
                    <p data-mesub-notice="" role="status" aria-busy="true">
                        Nothing to sign yet
                    </p>
                </>
            ),
        };
    }

    if (view.name === 'plan') {
        if (!plan.available) {
            return {
                step: 'plan',
                view: 'plan-closed',
                body: (
                    <>
                        <Hero kind="error" icon={plan.logo_url} />
                        <h2 id={titleId}>Plan closed</h2>
                        <p role="alert" data-mesub-error="">
                            This plan is not taking new subscribers right now.
                        </p>
                        <p data-mesub-funds="safe">{SAFE}</p>
                        <button type="button" data-mesub-done="" onClick={props.onClose}>
                            Close
                        </button>
                    </>
                ),
            };
        }
        return {
            step: 'plan',
            view: 'plan',
            body: (
                <>
                    {merchant}
                    <h2 id={titleId}>{plan.name}</h2>
                    <Price plan={plan} every={every} single={single} trial={trial} offered />
                    {ends ? (
                        <p data-mesub-ends="">
                            {single
                                ? `Access until ${ends}, when the plan ends. Nothing more is charged.`
                                : `Ends on ${ends}`}
                        </p>
                    ) : null}
                    {plan.description ? <p data-mesub-description="">{plan.description}</p> : null}
                    {trial > 0 ? <p data-mesub-footnote="">{TRIAL.cancelBefore(trial)}</p> : null}
                    <button type="button" data-mesub-submit="" onClick={props.onContinue}>
                        Continue with a wallet
                    </button>
                    <button type="button" data-mesub-cancel="" onClick={props.onClose}>
                        Cancel
                    </button>
                </>
            ),
        };
    }

    if (view.name === 'subscribed') {
        // Signed as one charge: no next one is announced, whatever came back.
        const nextCharge =
            view.single || trialing ? null : moment(view.subscription.next_charge_at);
        // In its trial: free until then, when the first charge comes.
        const freeUntil = trialing
            ? moment(
                  view.subscription.access_until ??
                      view.subscription.trial_ends_at ??
                      view.subscription.next_charge_at,
              )
            : null;
        // One charge: access stops at the plan's end, written as it was before signing.
        const accessUntil = view.single ? (ends ?? moment(view.subscription.access_until)) : null;
        const manage = manageLink(props.manageUrl, view.cancelUrl);

        return {
            step: 'subscribed',
            view: 'subscribed',
            body: (
                <>
                    <Hero kind="check" />
                    <h2 id={titleId}>{words.done}</h2>
                    <p title={exact}>{words.summary(plan.name, price, every)}</p>
                    {noCharge ? <p>{NO_CHARGE.note(noCharge)}</p> : null}
                    <dl data-mesub-summary="">
                        {freeUntil ? (
                            <div data-mesub-row="">
                                <dt>{TRIAL.freeUntil}</dt>
                                <dd>{freeUntil}</dd>
                            </div>
                        ) : null}
                        <div data-mesub-row="">
                            <dt>{trialing ? TRIAL.firstCharge : 'Paid today'}</dt>
                            {noCharge ? (
                                <dd>{NO_CHARGE.today}</dd>
                            ) : (
                                <dd title={exact}>
                                    {price}
                                    {planUsd(plan) ? <small>{planUsd(plan)}</small> : null}
                                </dd>
                            )}
                        </div>
                        {nextCharge ? (
                            <div data-mesub-row="">
                                <dt>Next charge</dt>
                                <dd>{nextCharge}</dd>
                            </div>
                        ) : null}
                        {accessUntil ? (
                            <div data-mesub-row="">
                                <dt>Access until</dt>
                                <dd>{accessUntil}</dd>
                            </div>
                        ) : null}
                        <div data-mesub-row="">
                            <dt>Pays from</dt>
                            <dd title={view.payer.address}>
                                {view.payer.icon ? (
                                    <img src={view.payer.icon} alt="" width={16} height={16} />
                                ) : null}
                                {shortAddress(view.payer.address)}
                            </dd>
                        </div>
                        {view.signature ? (
                            <div data-mesub-row="">
                                <dt>{words.transaction}</dt>
                                <dd>
                                    <Explorer
                                        signature={view.signature}
                                        chain={chain}
                                        label="View"
                                    />
                                </dd>
                            </div>
                        ) : null}
                    </dl>
                    <button type="button" data-mesub-done="" onClick={props.onClose}>
                        Done
                    </button>
                    {/* Only once it runs: where it is stopped is of no use before. */}
                    {manage ? (
                        <a
                            data-mesub-manage=""
                            data-mesub-external={manage.external ? '' : undefined}
                            href={manage.href}
                            // The merchant's own page opens in place; Mesub's, in a tab of its own.
                            {...(manage.external && {
                                target: '_blank',
                                rel: 'noopener noreferrer',
                            })}
                        >
                            Cancel any time
                        </a>
                    ) : null}
                </>
            ),
        };
    }

    const { wallet, account } = view.signer;

    if (view.name === 'preparing') {
        return {
            step: 'wallet',
            view: 'preparing',
            onBack: props.onWallets,
            body: (
                <>
                    <Hero kind="wait" icon={wallet.icon} />
                    <h2 id={titleId}>Preparing your subscription</h2>
                    <p data-mesub-notice="" role="status" aria-busy="true">
                        Nothing to sign yet
                    </p>
                </>
            ),
        };
    }

    if (view.name === 'review') {
        const { terms, costs } = view.prepared;
        // Only when Mesub pays the network fee (Mesub-io/backend#742): the wallet pays it back.
        const networkFee = tokenFeeOf(costs?.token_fee, plan);
        const nextCharge =
            trial > 0
                ? firstChargeAt(terms.message, trial)
                : (noCharge?.until ?? nextChargeAt(terms.message, plan.period_hours));
        // Nor a date past the plan's end, whatever the terms say: the row would promise a charge.
        const pastEnd = noChargeAt(Date.parse(nextCharge) - END_MARGIN_MS, plan.ends_at);
        const chargedAgain = noCharge ? !noCharge.planEnds : trial > 0 || (!single && !pastEnd);
        // What the transaction ends besides, in the words signed: never only behind the toggle.
        const endsOthers = termsEndsOthers(terms.message);
        return {
            step: 'review',
            view: 'review',
            onBack: props.onWallets,
            body: (
                <>
                    {merchant}
                    <h2 id={titleId}>{plan.name}</h2>
                    <Price
                        plan={plan}
                        every={every}
                        single={single}
                        trial={trial}
                        noCharge={noCharge}
                    />
                    {view.notice ? (
                        <p data-mesub-notice="" role="status">
                            {view.notice}
                        </p>
                    ) : null}
                    {/* The plan's screen promised one: a return, or this checkout, has none. */}
                    {trial === 0 && !noCharge && trialDays(plan) > 0 ? (
                        <p data-mesub-notice="" role="status">
                            {TRIAL.notThisTime}
                        </p>
                    ) : null}
                    {/* Few facts: the price is above, and the wallet shows the SOL it costs, if any. */}
                    <dl data-mesub-summary="">
                        <div data-mesub-row="">
                            <dt>Pays from</dt>
                            <dd title={account.address}>
                                <img src={wallet.icon} alt="" width={16} height={16} />
                                {shortAddress(account.address)}
                            </dd>
                        </div>
                        {networkFee ? (
                            <div data-mesub-row="">
                                <dt>Network fee</dt>
                                <dd>{networkFee}</dd>
                            </div>
                        ) : null}
                        {chargedAgain ? (
                            <div data-mesub-row="">
                                <dt>{trial > 0 ? TRIAL.firstCharge : 'Next charge'}</dt>
                                <dd>{moment(nextCharge)}</dd>
                            </div>
                        ) : null}
                        {ends ? (
                            <div data-mesub-row="">
                                {/* One charge: the plan's end is where the access bought stops. */}
                                <dt>{single ? 'Access until' : 'Plan ends'}</dt>
                                <dd>{ends}</dd>
                            </div>
                        ) : null}
                    </dl>
                    <details data-mesub-terms="">
                        <summary>The terms you sign</summary>
                        {/* A plain list, the rows of the one above: what a person needs of the terms. */}
                        <dl data-mesub-summary="">
                            {termsFacts(terms.message, plan).map((fact) => (
                                <div data-mesub-row="" key={fact.label}>
                                    <dt>{fact.label}</dt>
                                    <dd title={fact.full}>
                                        {fact.href ? (
                                            <a
                                                data-mesub-token=""
                                                href={fact.href}
                                                target="_blank"
                                                rel="noopener noreferrer"
                                            >
                                                {fact.value}
                                            </a>
                                        ) : (
                                            fact.value
                                        )}
                                        {fact.note ? <small> {fact.note}</small> : null}
                                    </dd>
                                </div>
                            ))}
                        </dl>
                    </details>
                    {endsOthers ? (
                        <p data-mesub-notice="" data-mesub-ends-others="" role="note">
                            {endsOthers}
                        </p>
                    ) : null}
                    {/* Last before the button: what clicking it starts. */}
                    <p data-mesub-footnote="">
                        {words.approvals(wallet.name)}{' '}
                        {noCharge
                            ? `${NO_CHARGE.note(noCharge)} Cancel anytime.`
                            : trial > 0
                              ? TRIAL.cancelBefore(trial)
                              : single
                                ? 'Nothing more is charged.'
                                : 'Cancel anytime.'}
                    </p>
                    <button
                        type="button"
                        data-mesub-submit=""
                        title={exact}
                        data-mesub-fit={trial > 0 || noCharge ? undefined : fit(price)}
                        onClick={() => props.onSign(view.signer, view.prepared)}
                    >
                        {words.go(price)}
                    </button>
                    <button type="button" data-mesub-cancel="" onClick={props.onClose}>
                        Cancel
                    </button>
                </>
            ),
        };
    }

    // Signing: the two approvals, and the transaction built between them.
    const terms = view.what === 'terms';
    const notice = view.notice ? (
        <p data-mesub-notice="" role="status">
            {view.notice}
        </p>
    ) : null;
    if (view.what === 'fresh') {
        return {
            step: 'approve',
            view: 'approve-fresh',
            onBack: props.onWallets,
            body: (
                <>
                    <Hero kind="wait" icon={wallet.icon} />
                    <h2 id={titleId}>{words.preparing}</h2>
                    {notice}
                    <p data-mesub-notice="" role="status" aria-busy="true">
                        Nothing to approve yet
                    </p>
                    <button type="button" data-mesub-cancel="" onClick={props.onClose}>
                        Cancel
                    </button>
                </>
            ),
        };
    }
    return {
        step: 'approve',
        view: `approve-${view.what}`,
        onBack: props.onWallets,
        body: (
            <>
                <Hero kind="wait" icon={wallet.icon} />
                <h2 id={titleId}>
                    {terms ? 'Sign the terms' : words.approve} in {wallet.name}
                </h2>
                <p title={terms ? undefined : exact}>
                    {terms
                        ? 'Step 1 of 2: a message, it moves nothing.'
                        : words.step2(price, every, single)}
                </p>
                {noCharge ? <p>{NO_CHARGE.note(noCharge)}</p> : null}
                {notice}
                <button type="button" data-mesub-cancel="" onClick={props.onClose}>
                    Cancel
                </button>
            </>
        ),
    };
}
