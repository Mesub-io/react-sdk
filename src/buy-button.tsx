import {
    forwardRef,
    useCallback,
    useEffect,
    useRef,
    useState,
    type ButtonHTMLAttributes,
    type MouseEvent,
    type RefObject,
} from 'react';
import { signedOut, type MesubApi } from './api';
import { useMesubInternal } from './context';
import { MesubClientError } from './errors';
import { grouped, priceOf } from './format';
import type { MesubOffer } from './types';

/**
 * Where a buy stands: `opening` is the link being made. Back to `idle` once the
 * checkout shows in a new tab; stays `opening` while the page leaves for it.
 */
export type BuyState = 'idle' | 'opening' | 'signed-out' | 'error';

/** What `useBuy()` returns. */
export interface UseBuyResult {
    state: BuyState;
    // The offer as the server shows it, once read; null while unread or unreadable.
    offer: MesubOffer | null;
    // What went wrong, in words to show; null otherwise.
    error: string | null;
    // Asks the server for a checkout link and opens it, in a new tab by default.
    buy(): Promise<void>;
}

/** Where the checkout opens: `new-tab` keeps your page open behind it. */
export type BuyTarget = 'new-tab' | 'same-tab';

export interface UseBuyOptions {
    // Called with the link instead of opening it: no tab is opened, the link is yours.
    onCheckout?: ((url: string) => void) | undefined;
    /**
     * `new-tab` (the default) opens the checkout in a new tab, and falls back to
     * this one when the browser blocks it (a popup blocker, an in-app wallet
     * browser). `same-tab` leaves your page for the checkout.
     */
    target?: BuyTarget | undefined;
}

type OfferPriced = Pick<MesubOffer, 'amount_display' | 'symbol' | 'mint'> &
    Partial<Pick<MesubOffer, 'token'>>;

/**
 * "49 USDC", from the offer's own display amount; "1,000 4B7X…ZbQb" for a token
 * off the list, which has no symbol: its short mint, as the checkout and the
 * plans name it. A bare amount only from a server that serves no mint.
 */
export function offerPrice(offer: OfferPriced): string {
    const { mint } = offer;
    if (typeof mint === 'string' && mint !== '') {
        return priceOf({ ...offer, mint, token: offer.token ?? null });
    }
    return `${grouped(offer.amount_display)}${offer.symbol ? ` ${offer.symbol}` : ''}`;
}

/** "Lifetime access" or "30 days of access". */
export function offerTerm(offer: Pick<MesubOffer, 'access_kind' | 'access_days'>): string {
    if (offer.access_kind === 'lifetime') return 'Lifetime access';
    const days = offer.access_days ?? 0;
    return `${days} ${days === 1 ? 'day' : 'days'} of access`;
}

function refusal(error: unknown): string {
    if (!(error instanceof MesubClientError)) return 'Something went wrong.';
    if (error.status === null) return 'The server did not answer. Try again.';
    // The API's words are for the merchant ("This customer holds..."): the buyer gets these.
    switch (error.code) {
        case 'lifetime_already_held':
        case 'offer_already_paid':
            return 'You already have lifetime access. There is nothing to buy.';
        case 'offer_archived':
        case 'offer_stopped':
            return 'This offer is no longer sold.';
        case 'purchase_cap_reached':
            return 'This offer cannot be bought right now.';
    }
    if (error.code === 'offer_not_found' || error.status === 404) return 'This offer is not sold.';
    return error.message;
}

// A blank tab, opened while the click still counts as a gesture: browsers block a
// tab opened after an await. Null when blocked.
function blankTab(): Window | null {
    try {
        const tab = window.open('', '_blank');
        if (tab) tab.opener = null;
        return tab;
    } catch {
        return null;
    }
}

/** Where the last buy stands, and of which offer. */
interface Held {
    offerId: string;
    state: BuyState;
    error: string | null;
}

/**
 * The checkout's link, of whoever is on screen as it comes in. The api changed meanwhile: another
 * customer signed in, or the page drew again with a `fetch` written in place. Asked once more, so
 * that nobody gets another's link or refusal. Null once the provider is gone.
 */
async function linkFor(offerId: string, api: MesubApi, live: RefObject<MesubApi | null>) {
    const first = await api.checkout(offerId).then(
        ({ url }) =>
            () =>
                url,
        (failure: unknown) => () => {
            throw failure;
        },
    );
    const now = live.current;
    if (!now) return null;
    if (now === api) return first();
    const { url } = await now.checkout(offerId);
    return live.current ? url : null;
}

const NOTHING: Omit<Held, 'offerId'> = { state: 'idle', error: null };

/**
 * The buy flow, for a button of your own: `buy()` opens the checkout page, in a
 * new tab by default. Call it straight from a click handler, so the browser
 * lets the tab open.
 */
export function useBuy(offerId: string, options: UseBuyOptions = {}): UseBuyResult {
    const { api, live } = useMesubInternal();
    const [held, setHeld] = useState<Held>({ ...NOTHING, offerId });
    const [read, setRead] = useState<{ offerId: string; offer: MesubOffer } | null>(null);
    // Another offer: neither the refusal nor the price of the one before is its own.
    const { state, error } = held.offerId === offerId ? held : NOTHING;
    const offer = read?.offerId === offerId ? read.offer : null;

    const latest = useRef({ options, offerId });
    latest.current = { options, offerId };
    const alive = useRef(true);
    useEffect(() => {
        alive.current = true;
        return () => {
            alive.current = false;
        };
    }, []);

    useEffect(() => {
        let live = true;
        api.offer(offerId).then(
            (offer) => live && setRead({ offerId, offer }),
            () => undefined,
        );
        return () => {
            live = false;
        };
    }, [api, offerId]);

    // Back from the checkout: the browser hands the page over as it was left, `opening`.
    useEffect(() => {
        const back = (event: PageTransitionEvent) => {
            if (event.persisted) setHeld((now) => ({ ...now, ...NOTHING }));
        };
        window.addEventListener('pageshow', back);
        return () => window.removeEventListener('pageshow', back);
    }, []);

    const buy = useCallback(async () => {
        const say = (state: BuyState, error: string | null = null) => {
            if (alive.current && latest.current.offerId === offerId) {
                setHeld({ offerId, state, error });
            }
        };
        say('opening');
        const { onCheckout, target = 'new-tab' } = latest.current.options;
        const tab = !onCheckout && target === 'new-tab' ? blankTab() : null;
        try {
            const url = await linkFor(offerId, api, live);
            // The page that asked is gone, for another customer's maybe.
            if (url === null) {
                tab?.close();
                return;
            }
            if (onCheckout) {
                onCheckout(url);
                say('idle');
            } else if (tab) {
                // A tab the customer closed meanwhile is left closed.
                if (!tab.closed) tab.location.href = url;
                say('idle');
            } else {
                // Same tab, or the new one was blocked: stays `opening` while the browser leaves.
                window.location.assign(url);
            }
        } catch (failure) {
            tab?.close();
            if (signedOut(failure)) say('signed-out', 'Sign in on this site to buy.');
            else say('error', refusal(failure));
        }
    }, [api, live, offerId]);

    return { state, offer, error, buy };
}

export interface BuyButtonProps extends UseBuyOptions, ButtonHTMLAttributes<HTMLButtonElement> {
    // The offer's id, as the Mesub dashboard shows it.
    offer: string;
}

/**
 * Buys an offer once: the merchant's server makes a checkout link for the
 * signed-in customer, and Mesub's checkout page opens in a new tab, your page
 * staying open behind it. When the browser blocks the tab, this tab goes to the
 * checkout instead. `target="same-tab"` always leaves your page; `onCheckout`
 * takes the link and opens nothing. Holds no key and never talks to Mesub.
 */
export const BuyButton = forwardRef<HTMLButtonElement, BuyButtonProps>(function BuyButton(
    { offer: offerId, onCheckout, target, children, onClick, disabled, type, ...rest },
    ref,
) {
    const { theme } = useMesubInternal();
    const { state, offer, error, buy } = useBuy(offerId, { onCheckout, target });
    const busy = state === 'opening';
    // A stopped offer, or one whose merchant took the paid purchases their tier
    // allows (Mesub-io/backend#853): the buyer cannot tell, and need not.
    const unsold = offer?.available === false;

    function click(event: MouseEvent<HTMLButtonElement>) {
        if (busy) return;
        onClick?.(event);
        if (!event.defaultPrevented) void buy();
    }

    const label = busy
        ? 'Opening checkout'
        : unsold
          ? 'Not available'
          : (children ?? (offer ? `Buy for ${offerPrice(offer)}` : 'Buy'));

    return (
        <>
            <button
                {...rest}
                ref={ref}
                type={type ?? 'button'}
                disabled={Boolean(disabled) || unsold}
                aria-busy={busy || undefined}
                aria-disabled={busy || undefined}
                onClick={click}
                data-mesub-subscribe=""
                data-mesub-buy=""
                data-mesub-state={busy ? 'signing' : 'idle'}
                data-mesub-theme={theme}
            >
                {label}
            </button>
            {error ? (
                <span
                    role="alert"
                    data-mesub-receipt=""
                    data-mesub-buy-error=""
                    data-mesub-theme={theme}
                >
                    {error}
                </span>
            ) : offer && !unsold ? (
                <span data-mesub-receipt="" data-mesub-theme={theme}>
                    {offerTerm(offer)}
                </span>
            ) : null}
        </>
    );
});
