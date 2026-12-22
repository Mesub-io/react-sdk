import {
    forwardRef,
    useCallback,
    useEffect,
    useRef,
    useState,
    type ButtonHTMLAttributes,
    type MouseEvent,
} from 'react';
import { useMesubInternal, type SubscribeState } from './context';
import { explorerUrl, moment } from './format';
import { checkoutWords, firstChargeOf, TRIAL } from './trial';
import type { MesubSubscription } from './types';

export interface UseSubscribeOptions {
    // Called once Mesub confirmed it, even if the dialog was closed meanwhile.
    onSubscribed?: ((subscription: MesubSubscription) => void) | undefined;
}

/** What `useSubscribe()` returns. */
export interface UseSubscribeResult {
    // `open` while the dialog is up and nothing is being signed.
    state: SubscribeState;
    subscription: MesubSubscription | null;
    // The transaction that made it, base58: it paid the first period, started a free trial,
    // or let back a customer who pays nothing yet (`subscription.no_charge_until`). Set when the wallet is its first signer.
    signature: string | null;
    // Opens the checkout. Resolves when it closes: the subscription, or null if it did not go through.
    subscribe(): Promise<MesubSubscription | null>;
}

/** What a plan's button shows, and of which plan. */
interface Held {
    plan: string;
    state: SubscribeState;
    subscription: MesubSubscription | null;
    signature: string | null;
}

const NOTHING: Omit<Held, 'plan'> = { state: 'idle', subscription: null, signature: null };

/** The subscribe flow, for a button of your own: `subscribe()` opens the Mesub checkout. */
export function useSubscribe(plan: string, options: UseSubscribeOptions = {}): UseSubscribeResult {
    const { subscribe: open } = useMesubInternal();

    const [held, setHeld] = useState<Held>({ ...NOTHING, plan });
    // Another plan: what the one before came to is not its own.
    const { state, subscription, signature } = held.plan === plan ? held : NOTHING;

    // Read at call time: the latest render's callback and plan, without a new `subscribe`.
    const latest = useRef({ options, plan });
    latest.current = { options, plan };
    const alive = useRef(true);
    useEffect(() => {
        alive.current = true;
        return () => {
            alive.current = false;
        };
    }, []);

    const subscribe = useCallback(async (): Promise<MesubSubscription | null> => {
        // Of this plan only, while the button is still about it.
        const update = (next: (now: Omit<Held, 'plan'>) => Partial<Held>) => {
            if (!alive.current || latest.current.plan !== plan) return;
            setHeld((now) => {
                const own = now.plan === plan ? now : NOTHING;
                return { ...own, ...next(own), plan };
            });
        };
        const result = await open({
            plan,
            onState: (state) => update(() => ({ state })),
            onSubscribed: (subscription, signature) => {
                // It may land after the dialog was closed: the button says so all the same.
                update(() => ({ state: 'subscribed', subscription, signature }));
                latest.current.options.onSubscribed?.(subscription);
            },
        });
        // Closed before the end: back to where it was. An earlier window's payment may have landed.
        update((now) => ({ state: now.subscription ? 'subscribed' : 'idle' }));
        return result;
    }, [open, plan]);

    return { state, subscription, signature, subscribe };
}

export interface SubscribeButtonProps
    extends UseSubscribeOptions, ButtonHTMLAttributes<HTMLButtonElement> {
    // The plan's slug, as set in the Mesub dashboard.
    plan: string;
}

const LABELS: Partial<Record<SubscribeState, string>> = {
    signing: 'Approve in your wallet',
    confirming: 'Confirming',
    subscribed: 'Subscribed',
};

/**
 * Opens the Mesub checkout for a plan. Busy is aria-disabled, not disabled, so
 * the keyboard focus stays on it; only subscribed disables it.
 */
export const SubscribeButton = forwardRef<HTMLButtonElement, SubscribeButtonProps>(
    function SubscribeButton(
        { plan, onSubscribed, children, onClick, disabled, type, ...rest },
        ref,
    ) {
        const { chain, theme } = useMesubInternal();
        const { state, subscription, signature, subscribe } = useSubscribe(plan, { onSubscribed });
        const busy = state === 'signing' || state === 'confirming';
        const trialing = subscription?.status === 'trialing';
        const unpaid = trialing || Boolean(subscription?.no_charge_until);
        // No clock is read before there is a date to write: Next.js refuses one as it prerenders.
        const due = subscription
            ? moment(trialing ? firstChargeOf(subscription) : subscription.next_charge_at)
            : null;

        function click(event: MouseEvent<HTMLButtonElement>) {
            if (busy) return;
            onClick?.(event);
            if (!event.defaultPrevented) void subscribe();
        }

        return (
            <>
                <button
                    {...rest}
                    ref={ref}
                    type={type ?? 'button'}
                    disabled={Boolean(disabled) || state === 'subscribed'}
                    aria-busy={busy || undefined}
                    aria-disabled={busy || undefined}
                    onClick={click}
                    data-mesub-subscribe=""
                    data-mesub-state={state}
                    data-mesub-theme={theme}
                >
                    {LABELS[state] ?? children ?? 'Subscribe'}
                </button>
                {state === 'subscribed' && (due || signature) ? (
                    <span data-mesub-receipt="" data-mesub-theme={theme}>
                        {due ? `${trialing ? TRIAL.firstCharge : 'Next charge'} ${due}` : null}
                        {due && signature ? ' · ' : null}
                        {signature ? (
                            <a href={explorerUrl(signature, chain)} target="_blank" rel="noopener">
                                {checkoutWords(unpaid ? 1 : 0).transaction}
                            </a>
                        ) : null}
                    </span>
                ) : null}
            </>
        );
    },
);
