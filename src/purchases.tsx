import { useCallback, useEffect, useRef, useState, type HTMLAttributes } from 'react';
import { routeMissing, signedOut } from './api';
import { offerPrice } from './buy-button';
import { useCurrentApi, useMesubInternal } from './context';
import { MesubClientError } from './errors';
import { day, explorerUrl } from './format';
import type { MesubPurchase } from './types';

/** What `usePurchases()` returns. */
export interface UsePurchasesResult {
    // `unsupported`: the server's @mesub/node predates purchases; nothing to show.
    state: 'loading' | 'ready' | 'signed-out' | 'unsupported' | 'error';
    // Newest first, paid ones only.
    purchases: MesubPurchase[];
    hasMore: boolean;
    error: string | null;
    reload(): Promise<void>;
}

/** The signed-in customer's purchases, read from the merchant's server. */
export function usePurchases(enabled = true): UsePurchasesResult {
    const { api, revision } = useMesubInternal();
    const [state, setState] = useState<UsePurchasesResult['state']>('loading');
    const [purchases, setPurchases] = useState<MesubPurchase[]>([]);
    const [hasMore, setHasMore] = useState(false);
    const [error, setError] = useState<string | null>(null);

    // The latest read wins: an older answer arriving late, another customer's maybe, is dropped.
    const latest = useRef(0);
    const isCurrent = useCurrentApi();
    const read = useCallback(async () => {
        if (!isCurrent(api)) return;
        const id = ++latest.current;
        try {
            const list = await api.purchases();
            if (!isCurrent(api) || id !== latest.current) return;
            setPurchases(list.purchases);
            setHasMore(list.has_more);
            setError(null);
            setState('ready');
        } catch (failure) {
            if (!isCurrent(api) || id !== latest.current) return;
            setPurchases([]);
            if (signedOut(failure)) setState('signed-out');
            else if (routeMissing(failure)) setState('unsupported');
            else {
                setError(
                    failure instanceof MesubClientError
                        ? failure.message
                        : 'Your purchases could not be read.',
                );
                setState('error');
            }
        }
    }, [api, isCurrent]);

    useEffect(() => {
        if (enabled) void read();
    }, [enabled, read, revision]);

    return { state, purchases, hasMore, error, reload: read };
}

/** "Lifetime", or "Until Jan 12, 2027, 18 days left" / "Ended Jan 12, 2027" on a pass. */
export function purchaseAccess(
    purchase: MesubPurchase,
    now = Date.now(),
): {
    term: string;
    live: boolean;
} {
    if (purchase.access_kind === 'lifetime') return { term: 'Lifetime', live: true };
    const until = Date.parse(purchase.access_until ?? '');
    const live = Number.isNaN(until) || until > now;
    const date = day(purchase.access_until) ?? '';
    if (!live) return { term: `Ended ${date}`, live };
    if (Number.isNaN(until)) return { term: 'Pass', live };
    // Whole days left, the last one counted: a pass ending tonight has 1 day left.
    const left = Math.max(1, Math.ceil((until - now) / 86_400_000));
    return { term: `Until ${date}, ${left} ${left === 1 ? 'day' : 'days'} left`, live };
}

/** One purchase, laid out as a subscription row is. */
export function PurchaseRow({ purchase }: { purchase: MesubPurchase }) {
    const { chain } = useMesubInternal();
    const access = purchaseAccess(purchase);
    const name = purchase.offer.name;
    return (
        <li data-mesub-subscription={purchase.id} data-mesub-purchase="">
            <div data-mesub-subscription-head="">
                {purchase.logo_url ? (
                    <img data-mesub-logo="" src={purchase.logo_url} alt="" />
                ) : (
                    <span data-mesub-logo="" aria-hidden="true">
                        {name.slice(0, 1).toUpperCase()}
                    </span>
                )}
                <div data-mesub-subscription-name="">
                    <strong>{name}</strong>
                    <span>by {purchase.project_name}</span>
                </div>
                <span data-mesub-status={access.live ? 'active' : 'ended'}>
                    {purchase.access_kind === 'lifetime'
                        ? 'Lifetime'
                        : access.live
                          ? 'Pass'
                          : 'Ended'}
                </span>
            </div>
            <dl data-mesub-summary="">
                <div data-mesub-row="">
                    <dt>Paid</dt>
                    <dd>
                        {purchase.tx_id ? (
                            <a
                                href={explorerUrl(purchase.tx_id, chain)}
                                target="_blank"
                                rel="noopener noreferrer"
                                title="See the transaction"
                            >
                                {offerPrice(purchase)}
                            </a>
                        ) : (
                            offerPrice(purchase)
                        )}
                    </dd>
                </div>
                <div data-mesub-row="">
                    <dt>On</dt>
                    <dd>{day(purchase.paid_at)}</dd>
                </div>
                <div data-mesub-row="">
                    <dt>Access</dt>
                    <dd>{access.term}</dd>
                </div>
            </dl>
        </li>
    );
}

export type MesubPurchasesProps = HTMLAttributes<HTMLDivElement>;

/**
 * The signed-in customer's purchases: what they bought once, when, for how
 * much, and how long it gives access. Shows nothing on a server that
 * predates purchases.
 */
export function MesubPurchases(props: MesubPurchasesProps) {
    const { theme } = useMesubInternal();
    const { state, purchases, hasMore, error, reload } = usePurchases();
    if (state === 'unsupported') return null;

    let body;
    if (state === 'loading') {
        body = (
            <p data-mesub-notice="" role="status" aria-busy="true">
                Loading your purchases
            </p>
        );
    } else if (state === 'signed-out') {
        body = <p data-mesub-empty="signed-out">Sign in on this site to see your purchases.</p>;
    } else if (state === 'error') {
        body = (
            <>
                <p role="alert" data-mesub-error="">
                    {error}
                </p>
                <button type="button" data-mesub-retry="" onClick={() => void reload()}>
                    Try again
                </button>
            </>
        );
    } else if (purchases.length === 0) {
        body = <p data-mesub-empty="none">You have bought nothing yet.</p>;
    } else {
        body = (
            <ul data-mesub-subscription-list="" aria-label="Your purchases">
                {purchases.map((purchase) => (
                    <PurchaseRow key={purchase.id} purchase={purchase} />
                ))}
            </ul>
        );
    }

    return (
        <div
            {...props}
            data-mesub-subscriptions=""
            data-mesub-purchases=""
            data-mesub-state={state}
            data-mesub-theme={theme}
        >
            {body}
            {state === 'ready' && hasMore ? (
                <p data-mesub-subscription-note="">
                    Only your most recent purchases are listed here.
                </p>
            ) : null}
        </div>
    );
}
