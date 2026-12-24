import type { UiWallet } from '@wallet-standard/react';
import { useState, type ReactNode } from 'react';
import { INSTALL_ICONS } from './brand';
import type { DialogScreen } from './dialog';
import { briefPrice, explorerUrl, fit, planUsd, tokenOf, unverifiedNote } from './format';
import { onMobile, openInWalletLinks } from './mobile';
import { NO_CHARGE, TRIAL, type NoCharge } from './trial';
import type { MesubPlan } from './types';
import {
    isSolanaWallet,
    lacking,
    ranked,
    signsOnly,
    usable,
    type Purpose,
    type SolanaChain,
} from './wallet';

const LAST_WALLET_KEY = 'mesub:last-wallet';

function lastWallet(): string | null {
    try {
        return localStorage.getItem(LAST_WALLET_KEY);
    } catch {
        return null;
    }
}

export function rememberWallet(name: string) {
    try {
        localStorage.setItem(LAST_WALLET_KEY, name);
    } catch {
        // Storage refused: the badge is a nicety.
    }
}

export function Hero({ kind, icon }: { kind: string; icon?: string | null | undefined }) {
    return (
        <div data-mesub-hero={kind} aria-hidden="true">
            {icon ? <img src={icon} alt="" width={56} height={56} /> : null}
        </div>
    );
}

export function Explorer({
    signature,
    chain,
    label,
}: {
    signature: string;
    chain: SolanaChain;
    label: string;
}) {
    return (
        <a
            data-mesub-explorer=""
            href={explorerUrl(signature, chain)}
            target="_blank"
            rel="noopener"
        >
            {label}
        </a>
    );
}

type Token = Pick<MesubPlan, 'symbol' | 'mint' | 'token'>;

/**
 * The token's image, before an amount: a verified token's only, over https.
 * Its box is fixed by the stylesheet, and one that fails to load is taken out.
 */
export function TokenLogo({ plan }: { plan: Token }) {
    const { logo } = tokenOf(plan);
    const [failed, setFailed] = useState<string | null>(null);
    if (!logo || failed === logo) return null;

    return (
        <img
            data-mesub-token-logo=""
            src={logo}
            alt=""
            width={20}
            height={20}
            loading="lazy"
            decoding="async"
            referrerPolicy="no-referrer"
            onError={() => setFailed(logo)}
        />
    );
}

/** The price of a plan, on the checkout: the amount, how often, then what is worth knowing of the token. */
export function Price({
    plan,
    every,
    single,
    trial,
    noCharge = null,
    offered = false,
}: {
    plan: Token & Pick<MesubPlan, 'amount_display' | 'amount_usd'>;
    every: string;
    single: boolean;
    // The days of its free trial, 0 for none: they come first, the amount after.
    trial: number;
    // This checkout pays nothing before a date: said first, the amount after when one comes.
    noCharge?: NoCharge | null;
    // Before the wallet is known: the trial is said to be for new subscribers.
    offered?: boolean;
}) {
    const usd = planUsd(plan);
    const note = unverifiedNote(plan);
    const price = briefPrice(plan);

    return (
        <p data-mesub-price="">
            {/* Short where it can be, the exact amount on hover; a long one shrinks. */}
            {noCharge ? (
                <>
                    <strong data-mesub-fit={fit(NO_CHARGE.price)}>{NO_CHARGE.price}</strong>
                    {noCharge.planEnds ? null : (
                        <span title={price.title}>{TRIAL.after(price.text, every)}</span>
                    )}
                </>
            ) : trial > 0 ? (
                <>
                    <strong data-mesub-fit={fit(TRIAL.free(trial))}>{TRIAL.free(trial)}</strong>
                    <span title={price.title}>{TRIAL.after(price.text, every)}</span>
                    {offered ? <small data-mesub-new-only="">{TRIAL.newOnly}</small> : null}
                </>
            ) : (
                <>
                    <strong title={price.title} data-mesub-fit={fit(price.text)}>
                        <TokenLogo plan={plan} />
                        {price.text}
                    </strong>
                    <span>{every}</span>
                </>
            )}
            {usd && !noCharge?.planEnds ? (
                <small data-mesub-usd="">{single ? usd : `${usd} ${every}`}</small>
            ) : null}
            {note ? (
                <small data-mesub-unverified="" title={plan.mint}>
                    {note}
                </small>
            ) : null}
        </p>
    );
}

/** Whose plan it is, above its name. */
export function Merchant({
    name,
    logoUrl,
    testNetwork,
}: {
    name: string;
    logoUrl: string | null;
    testNetwork: boolean;
}) {
    return (
        <div data-mesub-merchant="">
            {logoUrl ? <img src={logoUrl} alt="" width={56} height={56} /> : null}
            <strong>{name}</strong>
            {testNetwork ? <span data-mesub-network="devnet">Test network</span> : null}
        </div>
    );
}

export type WalletView =
    | { name: 'list' }
    | { name: 'waiting'; wallet: UiWallet }
    | { name: 'rejected'; wallet: UiWallet; message: string };

/** The wallet step: the installed wallets, then waiting on one, or its refusal. */
export function walletScreen({
    titleId,
    view,
    wallets,
    purpose,
    lead,
    step = 'wallet',
    openInWalletUrl,
    setView,
    pick,
    onBack,
}: {
    titleId: string;
    view: WalletView;
    // Every installed wallet: the ones that cannot do it are named, not hidden.
    wallets: readonly UiWallet[];
    purpose: Purpose;
    lead: string;
    step?: string;
    // The page a phone reopens in its wallet app: this one by default.
    openInWalletUrl?: string | undefined;
    setView(view: WalletView): void;
    pick(wallet: UiWallet): void;
    onBack(): void;
}): DialogScreen {
    const toList = () => setView({ name: 'list' });

    if (view.name === 'waiting') {
        return {
            step,
            view: 'wallet-waiting',
            onBack: toList,
            body: (
                <>
                    <Hero kind="wait" icon={view.wallet.icon} />
                    <h2 id={titleId}>Approve in {view.wallet.name}</h2>
                    <p>Check the {view.wallet.name} window.</p>
                    <button type="button" data-mesub-back="" onClick={toList}>
                        Use another wallet
                    </button>
                </>
            ),
        };
    }

    if (view.name === 'rejected') {
        return {
            step,
            view: 'wallet-rejected',
            onBack: toList,
            body: (
                <>
                    <Hero kind="error" icon={view.wallet.icon} />
                    <h2 id={titleId}>Request rejected</h2>
                    <p role="alert" data-mesub-error="">
                        {view.message}
                    </p>
                    <button type="button" data-mesub-submit="" onClick={() => pick(view.wallet)}>
                        Try again
                    </button>
                    <button type="button" data-mesub-back="" onClick={toList}>
                        Use another wallet
                    </button>
                </>
            ),
        };
    }

    const solana = wallets.filter(isSolanaWallet);
    const capable = ranked(
        solana.filter((wallet) => usable(wallet, purpose)),
        purpose,
    );
    const unable = solana.filter((wallet) => !usable(wallet, purpose));
    const reload = (
        <button type="button" data-mesub-reload="" onClick={() => window.location.reload()}>
            Reload
        </button>
    );

    // A phone's browser sees no wallet app: reopen this page inside one.
    if (solana.length === 0 && onMobile()) {
        const links = openInWalletLinks(
            openInWalletUrl ?? window.location.href,
            window.location.href,
        );
        return {
            step,
            view: 'wallet-none',
            onBack,
            body: (
                <>
                    <Hero kind="empty" />
                    <h2 id={titleId}>No Solana wallet found</h2>
                    <p>Open this page in your wallet.</p>
                    <div data-mesub-no-wallet="">
                        {links.map(({ wallet, href }) => (
                            <a key={wallet} data-mesub-open-in={wallet} href={href}>
                                <img src={INSTALL_ICONS[wallet]} alt="" width={28} height={28} />
                                {wallet}
                                <span>Open</span>
                            </a>
                        ))}
                    </div>
                    <p data-mesub-notice="">No wallet yet? The button takes you to the app.</p>
                </>
            ),
        };
    }

    if (solana.length === 0) {
        return {
            step,
            view: 'wallet-none',
            onBack,
            body: (
                <>
                    <Hero kind="empty" />
                    <h2 id={titleId}>No Solana wallet found</h2>
                    <p>Install one, then reload this page.</p>
                    <div data-mesub-no-wallet="">
                        <a
                            data-mesub-install=""
                            href="https://phantom.com"
                            target="_blank"
                            rel="noopener"
                        >
                            <img src={INSTALL_ICONS.Phantom} alt="" width={28} height={28} />
                            Phantom<span>Install</span>
                        </a>
                        <a
                            data-mesub-install=""
                            href="https://solflare.com"
                            target="_blank"
                            rel="noopener"
                        >
                            <img src={INSTALL_ICONS.Solflare} alt="" width={28} height={28} />
                            Solflare<span>Install</span>
                        </a>
                    </div>
                    {reload}
                </>
            ),
        };
    }

    // Installed, but missing what this takes: say which, and what it lacks.
    const cannot = [
        ...unable.map(
            (wallet) => `${wallet.name} cannot ${lacking(wallet, purpose).join(' or ')}.`,
        ),
        // Offered, last: it works only where Mesub pays the fee (Mesub-io/backend#742).
        ...(purpose === 'manage' ? capable.filter(signsOnly) : []).map(
            (wallet) =>
                `${wallet.name} cannot send a transaction, so it works only when Mesub pays the network fee.`,
        ),
    ];

    if (capable.length === 0) {
        return {
            step,
            view: 'wallet-unable',
            onBack,
            body: (
                <>
                    <Hero kind="empty" />
                    <h2 id={titleId}>This wallet cannot do it</h2>
                    <p>Use a wallet that can, such as Phantom or Solflare, then reload.</p>
                    <p role="alert" data-mesub-error="">
                        {cannot.join(' ')}
                    </p>
                    {reload}
                </>
            ),
        };
    }

    const last = lastWallet();
    return {
        step,
        view: 'wallet-list',
        onBack,
        body: (
            <>
                <h2 id={titleId}>Connect a wallet</h2>
                <p>{lead}</p>
                <ul data-mesub-wallets="" aria-label="Wallets in this browser">
                    {capable.map((wallet) => (
                        <li key={wallet.name}>
                            <button
                                type="button"
                                data-mesub-wallet={wallet.name}
                                onClick={() => pick(wallet)}
                            >
                                <img src={wallet.icon} alt="" width={28} height={28} />
                                {wallet.name}
                                {wallet.name === last ? (
                                    <span data-mesub-badge="">Last used</span>
                                ) : null}
                            </button>
                        </li>
                    ))}
                </ul>
                {cannot.length > 0 ? (
                    <p data-mesub-notice="" role="note">
                        {cannot.join(' ')}
                    </p>
                ) : null}
            </>
        ),
    };
}

/**
 * What went wrong, on the step it happened on. `moved` is the line that says
 * whether anything left the wallet: `safe` only when nothing can have landed.
 */
export interface Failure {
    step: string;
    title: string;
    message: ReactNode;
    moved: 'safe' | 'pending' | null;
    // Leads to another wallet all the same, with nothing said of the money.
    back?: boolean;
    // The one primary action.
    action: 'retry' | 'check' | 'close' | 'wallet' | 'subscribe';
    // The wallet's icon where the wallet failed, the merchant's elsewhere.
    icon: 'wallet' | 'merchant';
}

const PRIMARY: Record<Exclude<Failure['action'], 'close'>, string> = {
    retry: 'Try again',
    check: 'Check again',
    wallet: 'Use another wallet',
    subscribe: 'Subscribe again',
};

export function failureScreen({
    failure,
    titleId,
    icon,
    safe,
    pending,
    signature,
    chain,
    busy,
    onAct,
    onBack,
    backLabel,
}: {
    failure: Failure;
    titleId: string;
    icon: string | null | undefined;
    // The two money lines, in the flow's own words.
    safe: string;
    pending: string;
    signature: string | null;
    chain: SolanaChain;
    busy: boolean;
    onAct(action: Failure['action']): void;
    // Leaves the failure for the screen before it, and another wallet. Only when nothing can have
    // landed, or when the failure says so.
    onBack?: (() => void) | undefined;
    backLabel: string;
}): DialogScreen {
    const back = failure.moved === 'safe' || failure.back ? onBack : undefined;
    return {
        step: failure.step,
        view: `${failure.step}-failed-${failure.title}`,
        onBack: back,
        body: (
            <>
                <Hero kind={failure.moved === 'pending' ? 'pending' : 'error'} icon={icon} />
                <h2 id={titleId}>{failure.title}</h2>
                <p role="alert" data-mesub-error="">
                    {failure.message}
                </p>
                {failure.moved === 'safe' ? (
                    <p data-mesub-funds="safe">{safe}</p>
                ) : failure.moved === 'pending' ? (
                    <p data-mesub-funds="pending">{pending}</p>
                ) : null}
                {failure.moved === 'pending' && signature ? (
                    <Explorer signature={signature} chain={chain} label="View transaction" />
                ) : null}
                {failure.action === 'close' ? (
                    <button type="button" data-mesub-done="" onClick={() => onAct('close')}>
                        Close
                    </button>
                ) : (
                    <button
                        type="button"
                        data-mesub-submit=""
                        disabled={busy}
                        aria-busy={busy || undefined}
                        onClick={() => onAct(failure.action)}
                    >
                        {PRIMARY[failure.action]}
                    </button>
                )}
                {back && failure.action === 'retry' ? (
                    <button type="button" data-mesub-back="" onClick={back}>
                        {backLabel}
                    </button>
                ) : null}
            </>
        ),
    };
}

/** A 401: nobody is signed in on the merchant's site, so there is nothing to sign. */
export function signedOutScreen({
    titleId,
    step,
    message,
    safe,
    onClose,
}: {
    titleId: string;
    step: string;
    message: string;
    safe: string;
    onClose(): void;
}): DialogScreen {
    return {
        step,
        view: 'signed-out',
        body: (
            <>
                <Hero kind="error" />
                <h2 id={titleId}>Sign in first</h2>
                <p role="alert" data-mesub-error="">
                    {message}
                </p>
                <p data-mesub-funds="safe">{safe}</p>
                <button type="button" data-mesub-done="" onClick={onClose}>
                    Close
                </button>
            </>
        ),
    };
}
