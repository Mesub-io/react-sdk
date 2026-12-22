import { createContext, useCallback, useContext, useEffect, useRef, type RefObject } from 'react';
import type { MesubApi } from './api';
import type { MesubAction, MesubPlan, MesubSubscription } from './types';
import type { SolanaChain } from './wallet';

export type MesubTheme = 'light' | 'dark' | 'auto';

/** Where a subscribe stands: `open` is the dialog up with nothing being signed. */
export type SubscribeState = 'idle' | 'open' | 'signing' | 'confirming' | 'subscribed';

export interface SubscribeRequest {
    plan: string;
    onState(state: SubscribeState): void;
    // `signature` is the transaction's id, when the wallet is its first signer.
    onSubscribed(subscription: MesubSubscription, signature: string | null): void;
}

export interface ManageRequest {
    subscription: MesubSubscription;
    action: MesubAction;
}

/** What the provider hands to the hooks and the dialogs. Not part of the public API. */
export interface MesubInternal {
    api: MesubApi;
    // The one on screen when an answer comes in, for what outlives its window: a new one may be
    // another customer's, and null, once the provider is gone, is nobody's.
    live: RefObject<MesubApi | null>;
    // Where the merchant's routes are: what a send without an outcome is kept under.
    endpoint: string;
    chain: SolanaChain;
    // Set on the widget as data-mesub-theme; undefined leaves it to an ancestor.
    theme: MesubTheme | undefined;
    // Where "Cancel any time" leads: the merchant's own page, null for no button, undefined for Mesub's.
    manageUrl: string | null | undefined;
    // The page a phone without a wallet reopens in its wallet app; undefined for the current one.
    openInWalletUrl: string | undefined;
    // Lists the customer's purchases beside their subscriptions (the server's @mesub/node mounts them).
    purchases: boolean;
    // One read per slug, shared: a failed one is asked again next time.
    plan(slug: string): Promise<MesubPlan>;
    // Bumped when a subscription was made or changed: the lists read again.
    revision: number;
    // Opens the checkout. Resolves on close, with the subscription if it went through.
    subscribe(request: SubscribeRequest): Promise<MesubSubscription | null>;
    // Opens the cancel, resume or close dialog. Resolves on close.
    manage(request: ManageRequest): Promise<MesubSubscription | null>;
    // Opens the customer's subscription to that plan in a dialog: what the Manage button does.
    openSubscription(plan: string | undefined): void;
}

export const MesubContext = createContext<MesubInternal | null>(null);

export function useMesubInternal(): MesubInternal {
    const value = useContext(MesubContext);
    if (!value) throw new Error('@mesub/react must be used inside <MesubProvider>');
    return value;
}

/**
 * Whether an api is still the one on screen. A new one may be another customer's: what the one
 * before answers late shows nothing and plans nothing, nor does it once the component is gone.
 */
export function useCurrentApi(): (api: MesubApi) => boolean {
    const { api } = useMesubInternal();
    const current = useLive(api);
    return useCallback((asked) => current.current === asked, [current]);
}

/** The api as of now, null once the component is gone. */
export function useLive(api: MesubApi): RefObject<MesubApi | null> {
    const current = useRef<MesubApi | null>(api);
    current.current = api;
    useEffect(() => {
        current.current = api;
        return () => {
            current.current = null;
        };
    }, [api]);
    return current;
}
