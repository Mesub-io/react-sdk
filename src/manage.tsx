import { useWallets, type UiWallet } from '@wallet-standard/react';
import { useEffect, useId, useRef, useState } from 'react';
import { routeMissing, signedOut, unsaid } from './api';
import { useMesubInternal } from './context';
import { MesubDialog, type DialogScreen } from './dialog';
import { MesubClientError } from './errors';
import { DEPOSIT } from './deposit';
import { moment, noChargeAt, planEnd, shortAddress, tokenFeeOf, tokenOf } from './format';
import {
    Explorer,
    failureScreen,
    Hero,
    rememberWallet,
    signedOutScreen,
    walletScreen,
    type Failure,
    type WalletView,
} from './screens';
import {
    inTrial,
    STOPPED,
    neverPaid,
    planEndsFirst,
    RESUME,
    resumable,
    stillOpen,
    TRIAL,
    trialOver,
    useDatesPassing,
} from './trial';
import type { MesubAction, MesubDeposit, MesubPlan, MesubSubscription, Settled } from './types';
import {
    connectAccounts,
    feePayerOf,
    findConnected,
    hasFeature,
    inWords,
    signAndSend,
    signOnly,
    WalletError,
    type Signer,
} from './wallet';

export interface ManageProps {
    subscription: MesubSubscription;
    action: MesubAction;
    onClose(): void;
    // Something was sent or settled: the lists read again. Null when only the outcome is unknown.
    onChanged(subscription: MesubSubscription | null): void;
    // From the checkout: Mesub refused to build it, so the checkout says why it cannot subscribe.
    onRefused?: ((error: MesubClientError) => void) | undefined;
    // From the checkout: settled, and the checkout goes on instead of the done screen.
    onDone?: ((subscription: MesubSubscription) => void) | undefined;
    // Too late to resume: closes this window for a new checkout. Left out when there is no plan.
    onSubscribe?: (() => void) | undefined;
}

type View =
    | { name: 'confirm' }
    | { name: 'finding' }
    | { name: 'wallet'; pick: WalletView }
    | { name: 'building'; signer: Signer }
    // `signsFirst`: Mesub pays the fee, the wallet only signs (Mesub-io/backend#742).
    // `fee`: what a resume Mesub pays for costs the wallet in the plan's token, written out.
    | { name: 'approve'; signer: Signer; signsFirst: boolean; fee: string | null }
    // `signature` once the wallet sent it; `signed`, the transaction signed only, once
    // Mesub sends it. Its id is Mesub's fee payer's to sign, so it is not known here.
    | { name: 'confirming'; signer: Signer; signature: string | null; signed: string | null }
    | {
          name: 'done';
          subscription: MesubSubscription;
          signature: string | null;
          // Who got the deposit back, as the build said it: the subscription's own otherwise.
          deposit: MesubDeposit | null | undefined;
      }
    | {
          name: 'failed';
          failure: Failure;
          signer: Signer | null;
          signature: string | null;
          signed: string | null;
          icon: string | undefined;
      }
    | { name: 'signed-out' };

const FIND_TIMEOUT_MS = 4_000;
const SAFE = 'Nothing changed.';
const PENDING = 'The transaction may still land.';
/** Said once it left: the session does not say what became of it. */
const SIGN_IN_ELSEWHERE =
    'You are not signed in on this site any more. Sign in in another tab, then check again.';

const WORDS: Record<MesubAction, { ask: string; go: string; keep: string; done: string }> = {
    cancel: {
        ask: 'Cancel',
        go: 'Cancel subscription',
        keep: 'Keep it',
        done: 'Subscription cancelled',
    },
    resume: {
        ask: 'Resume',
        go: 'Resume subscription',
        keep: 'Not now',
        done: 'Subscription resumed',
    },
    close: { ask: 'Close', go: 'Close subscription', keep: 'Not now', done: 'Subscription closed' },
};

/** What the wallet is asked for, before it shows the transaction. */
const APPROVE = {
    sends: 'One transaction, sent by your wallet. It pays nothing but the network fee.',
    // Mesub-io/backend#742: Mesub's fee payer pays the fee in SOL, and sends it.
    signsFirst: 'One transaction, signed by your wallet. Mesub sends it and pays the network fee.',
    // A resume Mesub pays for costs the wallet the subscribe's network fee, in the plan's token.
    resumeSignsFirst: (unit: string) =>
        `One transaction, signed by your wallet. Mesub sends it, and your wallet pays the network fee in ${unit}.`,
    // The same, with the fee the build carries (Mesub-io/backend#742).
    resumeFee: (fee: string) =>
        `One transaction, signed by your wallet. Mesub sends it, and your wallet pays the network fee: ${fee}.`,
};

const stoppedByMerchant = (error: unknown) =>
    error instanceof MesubClientError && error.code === 'stopped_by_merchant';

const messageOf = (error: unknown) =>
    error instanceof MesubClientError ? error.message : 'Something went wrong.';

/** The confirms' `reason_code` for a transaction the chain may still take: checked, not rebuilt. */
const NOT_YET = ['cancellation_not_landed', 'resume_not_landed', 'close_not_landed'];

/**
 * It landed around the end of a free trial, and Mesub cannot tell yet on which
 * side: asked again, never signed again. No word on what may still land.
 */
const undated = (message: Failure['message']): Failure => ({
    step: 'confirming',
    title: 'Still confirming',
    message,
    moved: null,
    action: 'check',
    icon: 'wallet',
});

/** It landed after the free trial ended: coming back is a new checkout. */
const tooLateToResume = (message: Failure['message']): Failure => ({
    step: 'confirming',
    title: 'Too late to resume',
    message,
    moved: null,
    action: 'subscribe',
    icon: 'wallet',
});

/** The same two, said as another resume is asked for: the wallet made that one itself. */
function resumedAlready(action: MesubAction, error: unknown): Failure | null {
    if (action !== 'resume' || !(error instanceof MesubClientError)) return null;
    if (error.code === 'resume_undated') return undated(error.message);
    return error.code === 'subscription_stopped' ? tooLateToResume(error.message) : null;
}

/**
 * What a confirm that settled nothing comes to, by its `reason_code`, never by
 * its sentence. A code this version does not know is Mesub's sentence, and Try again.
 */
function unsettled(action: MesubAction, settled: Settled): Failure {
    const code = settled.reason_code;
    if (action === 'resume') {
        if (code === 'resume_undated') return undated(settled.reason);
        if (code === 'trial_over') return tooLateToResume(settled.reason);
        // Mesub settled it on its own since the last check, as too late.
        if (settled.subscription.stop_reason === 'trial_over') {
            return tooLateToResume(TRIAL.resumingLate);
        }
    }
    // Its blockhash ran out before it landed: nothing changed, and a new one is built.
    if (code === 'transaction_expired') {
        return {
            step: 'confirming',
            title: 'Transaction expired',
            message: 'The transaction expired before it landed. Try again with a new one.',
            moved: 'safe',
            action: 'retry',
            icon: 'wallet',
        };
    }
    if (code && NOT_YET.includes(code)) {
        return {
            step: 'confirming',
            title: 'Still confirming',
            message: `The ${action} has not landed yet. Wait a moment, then check again.`,
            moved: 'pending',
            action: 'check',
            icon: 'wallet',
        };
    }
    return {
        step: 'confirming',
        title: 'It did not go through',
        message: settled.reason,
        // Only a failure on chain is known to change nothing. Another code says what it says.
        moved: !code || code === 'transaction_failed' ? 'safe' : null,
        action: 'retry',
        icon: 'wallet',
    };
}

/**
 * Cancelling with a payment missed: the period it was for is not paid, so
 * access stops with the cancel, whatever `access_until` said while Mesub retried.
 */
const LATE = {
    cancelling: (access: boolean) =>
        `${access ? 'This subscription stops giving access now' : 'It stops now'}, and Mesub will not collect the missed payment. You can close it once the current period ends.`,
    cancelled:
        'This subscription no longer gives access, and Mesub will not collect the missed payment.',
};

/** Cancelling between two periods: true whether the next one was paid meanwhile or not. */
const PERIOD_OVER =
    'The period you paid for has ended, so this subscription may stop giving access now. Nothing more is charged.';

/** What the action does, before anything is signed. */
function consequence(
    action: MesubAction,
    subscription: MesubSubscription,
    planEndsAt: string | null,
): string {
    const end = subscription.access_until ?? subscription.current_period_end;
    const until = moment(end);
    if (action === 'cancel') {
        if (stillOpen(subscription)) {
            return STOPPED.cancelling(subscription.access ? until : null);
        }
        if (subscription.status === 'trialing') {
            // By the date, not the status read before: the first charge comes at the trial's end.
            return trialOver(subscription) && !planEndsFirst(subscription)
                ? TRIAL.cancellingLate
                : TRIAL.cancelling(until);
        }
        if (subscription.status === 'unpaid') return LATE.cancelling(subscription.access);
        // Its paid period is over and the next payment is not read yet: a cancel now drops the
        // days `access_until` lends meanwhile. Or it was paid since, on a page left open.
        const paidUntil = Date.parse(subscription.current_period_end ?? '');
        if (subscription.status === 'active' && subscription.access && paidUntil <= Date.now()) {
            return PERIOD_OVER;
        }
        return subscription.access && until
            ? `You keep access until ${until}. Nothing more is charged.`
            : 'It stops now. Nothing more is charged.';
    }
    if (action === 'resume') {
        if (neverPaid(subscription)) {
            // Its trial ran out with the window open: taking it back is a new checkout.
            if (!inTrial(subscription)) return TRIAL.resumingLate;
            if (resumable(subscription) && planEndsFirst(subscription)) {
                return TRIAL.resuming(until, true);
            }
        }
        // Its time ran out with the window open: the access already paid stays.
        if (!resumable(subscription)) {
            return RESUME.late(subscription.access ? until : null, inTrial(subscription));
        }
        // The plan ends before a charge can run: resuming brings none back.
        if (end && until && noChargeAt(Date.parse(end), planEndsAt)) {
            // Mesub paid its deposit, so it may pay this fee too, for one in the token: not "nothing".
            return subscription.deposit?.paid_by === 'mesub'
                ? `It runs again until ${planEnd(planEndsAt)}, when the plan ends. The plan charges nothing more; the network fee shows before you approve.`
                : `It runs again until ${planEnd(planEndsAt)}, when the plan ends. Nothing more is charged.`;
        }
        // Cancelled in its trial: nothing was charged before, and the first charge comes back.
        if (inTrial(subscription)) return TRIAL.resuming(until, false);
        if (subscription.paused) {
            return 'It runs again, but stays parked: nothing is charged while it is.';
        }
        return until
            ? `Charges start again on ${until}, as before.`
            : 'Charges start again, as before.';
    }
    return DEPOSIT.closing(subscription.deposit);
}

/**
 * What it became, once Mesub confirmed. `before`: as it stood when the window
 * opened. `deposit`: who got it back, on a close.
 */
function outcome(
    action: MesubAction,
    before: MesubSubscription,
    subscription: MesubSubscription,
    deposit: MesubDeposit | null | undefined,
): string {
    const until = moment(subscription.access_until ?? subscription.current_period_end);
    if (action === 'cancel') {
        if (stillOpen(before)) {
            return STOPPED.cancelled(subscription.access ? until : null);
        }
        // Opened in its trial, settled with a period paid: the first charge went before the cancel.
        if (before.status === 'trialing' && subscription.current_period_start) {
            return TRIAL.cancelledPaid(subscription.access ? until : null);
        }
        if (before.status === 'unpaid' && !subscription.access) return LATE.cancelled;
        if (neverPaid(subscription) && trialOver(subscription)) {
            return TRIAL.cancelledLate(subscription.access);
        }
        return subscription.access && until
            ? `You keep access until ${until}.`
            : 'Nothing more is charged.';
    }
    if (action === 'resume') {
        const next = moment(subscription.next_charge_at);
        if (next) {
            return `${subscription.status === 'trialing' ? TRIAL.firstCharge : 'Next charge'} ${next}.`;
        }
        return subscription.access && until ? `You keep access until ${until}.` : 'It runs again.';
    }
    return DEPOSIT.closed(deposit);
}

/** Mesub's daily bound on the fees it pays: nothing more for now, so no Try again. */
const BOUNDS = ['sponsor_attempts_reached', 'sponsor_failures_reached'];

const bounded = (error: unknown) =>
    error instanceof MesubClientError && error.code !== null && BOUNDS.includes(error.code);

/** Mesub's refusals of a transaction it did not send, nor will. */
const NEVER_SENT = [
    'transaction_expired',
    'transaction_refused',
    'transaction_used',
    'transaction_not_built',
    'not_our_transaction',
    'sponsor_refused',
];

const IN_DOUBT: Failure = {
    step: 'confirming',
    title: 'Still confirming',
    message: 'Mesub may have sent it. Wait a minute, then check again.',
    moved: 'pending',
    action: 'check',
    icon: 'wallet',
};

/**
 * What a submit refused or left unknown comes to (Mesub-io/backend#742). Unknown:
 * the same signed transaction is submitted again, which Mesub settles, never
 * signs twice. A refusal sent nothing: a new transaction, or, past Mesub's
 * daily bound, nothing more for now.
 */
function submitFailure(action: MesubAction, error: unknown, lost: boolean): Failure {
    // After a send that got no answer, only Mesub's own word on that transaction ends it.
    if (lost && !(error instanceof MesubClientError && NEVER_SENT.includes(error.code ?? ''))) {
        return { ...IN_DOUBT, message: signedOut(error) ? SIGN_IN_ELSEWHERE : IN_DOUBT.message };
    }
    // A server whose @mesub/node predates the route: trying again cannot help.
    if (routeMissing(error)) {
        return {
            step: 'confirming',
            title: `Cannot ${action} it`,
            message: "This site's server must update @mesub/node to do this.",
            moved: 'safe',
            action: 'close',
            icon: 'wallet',
        };
    }
    const status = error instanceof MesubClientError ? error.status : null;
    const code = error instanceof MesubClientError ? error.code : null;
    // A limit counted before anything was sent, and Kora down: nothing left.
    const unsent = code === 'sponsor_unavailable' || status === 429;
    if (code === 'submit_in_progress' || (unsaid(error) && !unsent)) return IN_DOUBT;
    return {
        step: 'confirming',
        title: bounded(error) ? `Cannot ${action} it now` : 'It did not go through',
        message: messageOf(error),
        moved: 'safe',
        action: bounded(error) ? 'close' : 'retry',
        icon: 'wallet',
    };
}

/**
 * The window that cancels, resumes or closes one subscription: the wallet that
 * pays it signs and sends one transaction, then the server confirms it. When
 * Mesub pays the fee (`signs_first`), the wallet only signs it, and the server
 * submits it.
 */
export function Manage({
    subscription,
    action,
    onClose,
    onChanged,
    onRefused,
    onDone,
    onSubscribe,
}: ManageProps) {
    const { api, chain, plan: readPlan, openInWalletUrl } = useMesubInternal();
    const wallets = useWallets();
    const titleId = useId();
    const words = WORDS[action];
    const payer = subscription.wallet;
    useDatesPassing(subscription);

    const [view, setViewState] = useState<View>({ name: 'confirm' });
    const [checking, setChecking] = useState(false);
    // The plan's name, when it can be read: its slug stands in until then.
    const [planName, setPlanName] = useState(subscription.plan ?? 'this subscription');
    // Its end date, which decides whether resuming brings a charge back.
    const [planEndsAt, setPlanEndsAt] = useState<string | null>(null);
    // The plan's token, for the fee a resume Mesub pays for costs in it.
    const [tokenUnit, setTokenUnit] = useState<string | null>(null);
    // The plan as served, for a fee in its token written as its price is.
    const [servedPlan, setServedPlan] = useState<MesubPlan | null>(null);
    // Who paid the deposit and gets it back, as the last build said it.
    const deposit = useRef<MesubDeposit | null | undefined>(subscription.deposit);

    const alive = useRef(true);
    const attempt = useRef(0);
    const shown = useRef<View>(view);
    const checkingNow = useRef(false);
    // A submit of the transaction signed got no answer that says what became of it.
    const lost = useRef(false);
    const latest = useRef({ wallets, onChanged, onRefused, onDone });
    latest.current = { wallets, onChanged, onRefused, onDone };

    function setView(next: View) {
        shown.current = next;
        setViewState(next);
    }

    function begin() {
        const id = ++attempt.current;
        return () => alive.current && id === attempt.current;
    }

    useEffect(() => {
        alive.current = true;
        if (subscription.plan) {
            readPlan(subscription.plan).then(
                (served) => {
                    if (!alive.current) return;
                    setPlanName(served.name);
                    setPlanEndsAt(served.ends_at);
                    setTokenUnit(tokenOf(served).unit);
                    setServedPlan(served);
                },
                () => undefined,
            );
        }
        return () => {
            alive.current = false;
        };
        // Once per opening.
    }, []);

    function fail(
        failure: Failure,
        signer: Signer | null,
        signature: string | null = null,
        icon = signer?.wallet.icon,
        signed: string | null = null,
    ) {
        setView({ name: 'failed', failure, signer, signature, signed, icon });
    }

    // The wallet already showing the paying account signs; else the subscriber picks one.
    async function start() {
        if (shown.current.name !== 'confirm') return;
        if (action === 'resume' && !resumable(subscription)) return;
        const current = begin();
        setView({ name: 'finding' });
        // A wallet that never answers a silent connect must not hold the dialog.
        const signer = await Promise.race([
            findConnected(latest.current.wallets, payer, 'manage'),
            new Promise<null>((resolve) => setTimeout(() => resolve(null), FIND_TIMEOUT_MS)),
        ]);
        if (!current()) return;
        if (signer) await run(signer);
        else setView({ name: 'wallet', pick: { name: 'list' } });
    }

    async function pick(wallet: UiWallet) {
        if (shown.current.name !== 'wallet' || shown.current.pick.name === 'waiting') return;
        const current = begin();
        setView({ name: 'wallet', pick: { name: 'waiting', wallet } });

        let accounts;
        try {
            accounts = await connectAccounts(wallet);
        } catch (refusal) {
            if (!current()) return;
            const message = `${wallet.name} said: ${refusal instanceof Error ? refusal.message : 'it did not connect.'}`;
            setView({ name: 'wallet', pick: { name: 'rejected', wallet, message } });
            return;
        }
        if (!current()) return;
        const account = accounts.find((entry) => entry.address === payer);
        if (!account) {
            // Not the wallet that pays this one: nothing is built, nothing is signed.
            const on = accounts[0]
                ? `${wallet.name} is on ${shortAddress(accounts[0].address)}`
                : `${wallet.name} shared no Solana account`;
            fail(
                {
                    step: 'wallet',
                    title: 'Wrong wallet',
                    message: `${on}, and this subscription is paid from ${shortAddress(payer)}. Switch to that account in your wallet, then try again.`,
                    moved: 'safe',
                    action: 'wallet',
                    icon: 'wallet',
                },
                null,
                null,
                wallet.icon,
            );
            return;
        }
        rememberWallet(wallet.name);
        await run({ wallet, account });
    }

    async function run(signer: Signer) {
        const current = begin();
        setView({ name: 'building', signer });
        let transaction;
        let signsFirst;
        let fee: string | null = null;
        try {
            const built = await api.build(action, subscription.id);
            transaction = built.transaction;
            // Any truthy value: a server may write it `'wallet'`, as a subscribe does.
            signsFirst = Boolean(built.signs_first);
            // Fresher than the subscription read before: what the account on chain says.
            deposit.current = built.deposit ?? subscription.deposit;
            fee = servedPlan ? tokenFeeOf(built.token_fee, servedPlan) : null;
        } catch (error) {
            if (!current()) return;
            if (signedOut(error)) {
                setView({ name: 'signed-out' });
                return;
            }
            const refused = error instanceof MesubClientError && error.status !== null;
            // Mesub's daily bound on the fees it pays is a refusal for now, as final as any.
            const final = refused && (error.status !== 429 || bounded(error));
            // Done elsewhere since the list was read: Mesub recorded it as it refused, so read again.
            if (refused && error.status === 409) latest.current.onChanged(null);
            const already = resumedAlready(action, error);
            if (already) {
                fail(already, signer);
                return;
            }
            if (final && latest.current.onRefused) {
                latest.current.onRefused(error);
                return;
            }
            fail(
                {
                    step: 'approve',
                    title: refused ? `Cannot ${action} it` : 'No answer',
                    // The merchant stopped it since it was read: in the checkout's own words.
                    message: stoppedByMerchant(error)
                        ? STOPPED.refused(servedPlan?.project_name ?? 'The merchant')
                        : messageOf(error),
                    moved: 'safe',
                    // Mesub's refusal is final for now; a silence is worth another try.
                    action: final ? 'close' : 'retry',
                    icon: 'wallet',
                },
                signer,
            );
            return;
        }
        if (!current()) return;

        // Another transaction: nothing of it was sent yet.
        lost.current = false;
        // Picked before the build said which: a wallet may only sign, or only send.
        const needed = signsFirst ? 'solana:signTransaction' : 'solana:signAndSendTransaction';
        if (!hasFeature(signer.wallet, needed)) {
            fail(
                {
                    step: 'approve',
                    title: 'Use another wallet',
                    message: `${signer.wallet.name} cannot ${inWords(needed)}. Open this account in another wallet, then try again.`,
                    moved: 'safe',
                    action: 'wallet',
                    icon: 'wallet',
                },
                signer,
            );
            return;
        }

        // Sent by the wallet only when the wallet pays its fee: never one that names another payer.
        const payer = feePayerOf(transaction);
        if (!signsFirst && payer !== null && payer !== signer.account.address) {
            fail(
                {
                    step: 'approve',
                    title: `Cannot ${action} it`,
                    message: 'This transaction is not paid by your wallet, so it was not sent.',
                    moved: 'safe',
                    action: 'close',
                    icon: 'wallet',
                },
                signer,
            );
            return;
        }

        setView({ name: 'approve', signer, signsFirst, fee });
        if (signsFirst) {
            let signed;
            try {
                // Signed only: Mesub's fee payer signs it too, and Mesub sends it.
                ({ transaction: signed } = await signOnly(signer, chain, transaction));
            } catch (error) {
                if (!current()) return;
                fail(
                    {
                        step: 'approve',
                        title: 'Not approved',
                        message:
                            error instanceof WalletError
                                ? error.message
                                : `${signer.wallet.name} did not sign it.`,
                        moved: 'safe',
                        action: 'retry',
                        icon: 'wallet',
                    },
                    signer,
                );
                return;
            }
            if (!current()) return;
            await submit(signer, signed);
            return;
        }

        let signature;
        try {
            // The wallet signs AND sends this one: Mesub signs nothing of it.
            signature = await signAndSend(signer, chain, transaction);
        } catch (error) {
            if (!current()) return;
            fail(
                {
                    step: 'approve',
                    title: 'Not approved',
                    message:
                        error instanceof WalletError
                            ? error.message
                            : `${signer.wallet.name} did not send it.`,
                    moved: 'safe',
                    action: 'retry',
                    icon: 'wallet',
                },
                signer,
            );
            return;
        }
        // Sent: whatever the dialog does next, the lists are out of date.
        latest.current.onChanged(null);
        if (!current()) return;
        await confirm(signer, signature);
    }

    // Also "Check again": the same confirm is answered the same, and sends nothing.
    async function confirm(signer: Signer, signature: string) {
        const current = begin();
        setView({ name: 'confirming', signer, signature, signed: null });
        try {
            const settled = await api.confirm(action, subscription.id, signature);
            latest.current.onChanged(settled.reason ? null : settled.subscription);
            if (!current()) return;
            if (settled.reason) {
                const failure = unsettled(action, settled);
                fail(failure, signer, failure.action === 'check' ? signature : null);
                return;
            }
            if (latest.current.onDone) latest.current.onDone(settled.subscription);
            else {
                setView({
                    name: 'done',
                    subscription: settled.subscription,
                    signature,
                    deposit: deposit.current,
                });
            }
        } catch (error) {
            if (!current()) return;
            // The wallet sent it: a sign-in lost since, a limit, or a page that is not the routes'
            // does not say it did not land. Only Mesub's own refusal of the confirm ends it.
            const status = error instanceof MesubClientError ? error.status : null;
            const code = error instanceof MesubClientError ? error.code : null;
            const refused =
                !unsaid(error) && code !== null && ![401, 403, 404].includes(status ?? 0);
            fail(
                refused
                    ? {
                          step: 'confirming',
                          title: 'Could not confirm it',
                          message: messageOf(error),
                          moved: null,
                          action: 'close',
                          icon: 'wallet',
                      }
                    : {
                          step: 'confirming',
                          title: 'Still confirming',
                          message: signedOut(error)
                              ? SIGN_IN_ELSEWHERE
                              : `If ${signer.wallet.name} shows the transaction as sent, wait a minute, then check again.`,
                          moved: 'pending',
                          action: 'check',
                          icon: 'wallet',
                      },
                signer,
                signature,
            );
        }
    }

    // Also "Check again" after a submit: the same transaction is settled again, never signed twice.
    async function submit(signer: Signer, signed: string) {
        const current = begin();
        setView({ name: 'confirming', signer, signature: null, signed });
        try {
            const settled = await api.submitSigned(action, subscription.id, signed);
            latest.current.onChanged(settled.reason ? null : settled.subscription);
            if (!current()) return;
            if (settled.reason) {
                const failure = unsettled(action, settled);
                lost.current = failure.action === 'check';
                fail(failure, signer, null, undefined, lost.current ? signed : null);
                return;
            }
            if (latest.current.onDone) latest.current.onDone(settled.subscription);
            else {
                setView({
                    name: 'done',
                    subscription: settled.subscription,
                    signature: null,
                    deposit: deposit.current,
                });
            }
        } catch (error) {
            if (!current()) return;
            if (signedOut(error) && !lost.current) {
                setView({ name: 'signed-out' });
                return;
            }
            const failure = submitFailure(action, error, lost.current);
            lost.current = failure.moved === 'pending';
            // Perhaps sent: the lists may be out of date.
            if (lost.current) latest.current.onChanged(null);
            fail(failure, signer, null, undefined, failure.moved === 'pending' ? signed : null);
        }
    }

    async function checkAgain(signer: Signer, sent: { signature: string } | { signed: string }) {
        if (checkingNow.current) return;
        checkingNow.current = true;
        setChecking(true);
        try {
            if ('signature' in sent) await confirm(signer, sent.signature);
            else await submit(signer, sent.signed);
        } finally {
            checkingNow.current = false;
            if (alive.current) setChecking(false);
        }
    }

    function toWallets() {
        attempt.current++;
        setView({ name: 'wallet', pick: { name: 'list' } });
    }

    function toConfirm() {
        attempt.current++;
        setView({ name: 'confirm' });
    }

    const tooLate = action === 'resume' && !resumable(subscription);
    let screen: DialogScreen;
    if (view.name === 'signed-out') {
        screen = signedOutScreen({
            titleId,
            step: 'confirm',
            message: 'You are not signed in on this site. Sign in here first, then try again.',
            safe: SAFE,
            onClose,
        });
    } else if (view.name === 'wallet') {
        screen = walletScreen({
            titleId,
            view: view.pick,
            wallets,
            purpose: 'manage',
            lead: `The one that pays this subscription: ${shortAddress(payer)}.`,
            openInWalletUrl,
            setView: (pickView) => {
                attempt.current++;
                setView({ name: 'wallet', pick: pickView });
            },
            pick: (wallet) => void pick(wallet),
            onBack: toConfirm,
        });
    } else if (view.name === 'failed') {
        const { signer, signature, signed } = view;
        // With no plan to open, nothing is offered but to close.
        const failure: Failure =
            view.failure.action === 'subscribe' && !onSubscribe
                ? { ...view.failure, action: 'close' }
                : view.failure;
        screen = failureScreen({
            failure,
            titleId,
            icon: view.icon,
            safe: SAFE,
            pending: PENDING,
            signature,
            chain,
            busy: checking,
            onAct: (next) => {
                if (next === 'close') onClose();
                else if (next === 'subscribe') onSubscribe?.();
                else if (next === 'check' && signer && signature) {
                    void checkAgain(signer, { signature });
                } else if (next === 'check' && signer && signed) {
                    void checkAgain(signer, { signed });
                } else if (next === 'wallet' || !signer) toWallets();
                else void run(signer);
            },
            onBack: toConfirm,
            backLabel: 'Back',
        });
    } else if (view.name === 'confirm') {
        screen = {
            step: 'confirm',
            view: 'confirm',
            body: (
                <>
                    <h2 id={titleId}>
                        {words.ask} {planName}?
                    </h2>
                    <p>{consequence(action, subscription, planEndsAt)}</p>
                    <dl data-mesub-summary="">
                        <div data-mesub-row="">
                            <dt>Signed by</dt>
                            <dd title={payer}>{shortAddress(payer)}</dd>
                        </div>
                    </dl>
                    {/* Too late to resume, the window left open: nothing to sign any more. */}
                    {tooLate ? null : (
                        <button type="button" data-mesub-submit="" onClick={() => void start()}>
                            {words.go}
                        </button>
                    )}
                    <button type="button" data-mesub-cancel="" onClick={onClose}>
                        {tooLate ? 'Done' : words.keep}
                    </button>
                </>
            ),
        };
    } else if (view.name === 'finding' || view.name === 'building') {
        screen = {
            step: 'wallet',
            view: view.name,
            onBack: toConfirm,
            body: (
                <>
                    <Hero
                        kind="wait"
                        icon={view.name === 'building' ? view.signer.wallet.icon : null}
                    />
                    <h2 id={titleId}>
                        {view.name === 'finding' ? 'Looking for your wallet' : 'Preparing'}
                    </h2>
                    <p data-mesub-notice="" role="status" aria-busy="true">
                        Nothing to sign yet
                    </p>
                </>
            ),
        };
    } else if (view.name === 'approve') {
        screen = {
            step: 'approve',
            view: 'approve',
            onBack: toConfirm,
            body: (
                <>
                    <Hero kind="wait" icon={view.signer.wallet.icon} />
                    <h2 id={titleId}>Approve in {view.signer.wallet.name}</h2>
                    <p>
                        {!view.signsFirst
                            ? APPROVE.sends
                            : action === 'resume'
                              ? view.fee
                                  ? APPROVE.resumeFee(view.fee)
                                  : APPROVE.resumeSignsFirst(tokenUnit ?? "the plan's token")
                              : APPROVE.signsFirst}
                    </p>
                    <button type="button" data-mesub-cancel="" onClick={onClose}>
                        Cancel
                    </button>
                </>
            ),
        };
    } else if (view.name === 'confirming') {
        screen = {
            step: 'confirming',
            view: 'confirming',
            body: (
                <>
                    <Hero kind="wait" icon={view.signer.wallet.icon} />
                    <h2 id={titleId}>Confirming on Solana</h2>
                    <p>This can take up to a minute.</p>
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
    } else {
        screen = {
            step: 'done',
            view: 'done',
            body: (
                <>
                    <Hero kind="check" />
                    <h2 id={titleId}>{words.done}</h2>
                    <p>{outcome(action, subscription, view.subscription, view.deposit)}</p>
                    {view.signature ? (
                        <Explorer
                            signature={view.signature}
                            chain={chain}
                            label="View transaction"
                        />
                    ) : null}
                    <button type="button" data-mesub-done="" onClick={onClose}>
                        Done
                    </button>
                </>
            ),
        };
    }

    return <MesubDialog screen={screen} titleId={titleId} onClose={onClose} />;
}
