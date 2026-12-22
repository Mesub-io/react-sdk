import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { MesubProvider, SubscribeButton, useSubscribe, type SolanaChain } from '../src';
import {
    base58,
    base64,
    bodies,
    checkout,
    endingTerms,
    ENDPOINT,
    FRESH,
    json,
    made,
    never,
    plan,
    prepared,
    refusal,
    server,
    subscription,
    TERMS,
    TX_BYTES,
    WALLET,
    type Handler,
} from './helpers';
import { CLIENT_FEATURES } from '../src/api';
import { planEnd } from '../src/format';
import { registerWallet, signedBy, type FakeWalletOptions } from './wallets';

const routes: Record<string, Handler> = {
    'GET /plans/pro': () => json(200, plan),
    'POST /subscriptions': () => json(201, prepared()),
    'POST /subscriptions/sub_1/submit': () => json(201, { subscription: subscription() }),
};

function setup({
    overrides,
    chain,
    openInWalletUrl,
    wallet: walletOptions = {},
}: {
    overrides?: Record<string, Handler>;
    chain?: SolanaChain;
    openInWalletUrl?: string;
    // False: no wallet installed.
    wallet?: FakeWalletOptions | false;
} = {}) {
    const fetch = server(checkout({ ...routes, ...overrides }));
    const onSubscribed = vi.fn();
    const wallet = walletOptions === false ? null : registerWallet(walletOptions);
    render(
        <MesubProvider
            endpoint={ENDPOINT}
            chain={chain}
            fetch={fetch}
            openInWalletUrl={openInWalletUrl}
        >
            <SubscribeButton plan="pro" onSubscribed={onSubscribed} />
        </MesubProvider>,
    );
    return { fetch, onSubscribed, wallet: wallet! };
}

const button = () => screen.getByRole('button', { name: /^(Subscribe|Subscribed)$/ });
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));

/** Click Subscribe, then Continue: the wallet list is up. */
async function toWallets() {
    fireEvent.click(button());
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Continue with a wallet' }));
    return dialog;
}

/** Up to the review: the wallet connected and the server prepared the subscription. */
async function toReview(name = 'Fake Wallet') {
    const dialog = await toWallets();
    fireEvent.click(await within(dialog).findByRole('button', { name }));
    await within(dialog).findByRole('button', { name: 'Sign and pay 2 USDC' });
    return dialog;
}

const sign = () => click('Sign and pay 2 USDC');

describe('subscribing, from the click to Done', () => {
    it('shows the plan, connects, shows the costs, signs the terms then the transaction, and submits', async () => {
        const { fetch, wallet, onSubscribed } = setup();

        fireEvent.click(button());
        const dialog = await screen.findByRole('dialog');

        // The plan first: its name, price and period, before any wallet.
        expect(await within(dialog).findByRole('heading', { name: 'Pro' })).toBeTruthy();
        expect(within(dialog).getByText('2 USDC')).toBeTruthy();
        expect(within(dialog).getByText('every 3 days')).toBeTruthy();
        expect(within(dialog).getByText('Fraise')).toBeTruthy();
        // A mainnet plan: no test-network badge.
        expect(within(dialog).queryByText('Test network')).toBeNull();
        expect(dialog.getAttribute('data-mesub-step')).toBe('plan');
        expect(made(fetch)).toEqual(['GET /plans/pro']);

        click('Continue with a wallet');
        expect(dialog.getAttribute('data-mesub-step')).toBe('wallet');
        fireEvent.click(await within(dialog).findByRole('button', { name: 'Fake Wallet' }));

        // The costs, before the wallet is asked to sign anything.
        await within(dialog).findByRole('button', { name: 'Sign and pay 2 USDC' });
        expect(dialog.getAttribute('data-mesub-step')).toBe('review');
        // No SOL figures on the review: the wallet shows them.
        expect(within(dialog).queryByText(/SOL/)).toBeNull();
        expect(within(dialog).queryByText('Due today')).toBeNull();
        expect(within(dialog).getByText('Wa11…1111')).toBeTruthy();
        // The terms as a short list: this message has only lines for machines, so none shows.
        expect(within(dialog).getByText('The terms you sign')).toBeTruthy();
        expect(within(dialog).queryByText('Nonce')).toBeNull();
        expect(wallet.signMessage).not.toHaveBeenCalled();
        expect(wallet.signTransaction).not.toHaveBeenCalled();
        expect(bodies(fetch, 'POST /subscriptions')).toEqual([
            { plan: 'pro', wallet: WALLET, features: CLIENT_FEATURES },
        ]);

        sign();
        expect(
            await within(dialog).findByRole('heading', { name: 'You are subscribed' }),
        ).toBeTruthy();
        expect(dialog.getAttribute('data-mesub-step')).toBe('subscribed');

        // The terms first, over their UTF-8 bytes, then the transaction, signed and not sent.
        expect(wallet.signMessage).toHaveBeenCalledTimes(1);
        expect(wallet.signMessage.mock.calls[0]![0]).toEqual({
            account: wallet.account,
            message: new TextEncoder().encode(TERMS),
        });
        expect(wallet.signTransaction).toHaveBeenCalledTimes(1);
        expect(wallet.signTransaction.mock.calls[0]![0]).toEqual({
            account: wallet.account,
            chain: 'solana:mainnet',
            transaction: TX_BYTES,
        });
        expect(wallet.signMessage.mock.invocationCallOrder[0]).toBeLessThan(
            wallet.signTransaction.mock.invocationCallOrder[0]!,
        );
        expect(wallet.signAndSendTransaction).not.toHaveBeenCalled();
        expect(wallet.disconnect).not.toHaveBeenCalled();

        // Exactly these requests, with the cookie, and what the wallet signed.
        expect(made(fetch)).toEqual([
            'GET /plans/pro',
            'POST /subscriptions',
            FRESH,
            'POST /subscriptions/sub_1/submit',
        ]);
        expect(bodies(fetch, 'POST /subscriptions/sub_1/submit')).toEqual([
            {
                transaction: base64(signedBy(wallet.signature, TX_BYTES)),
                terms_signature: base58(wallet.signature),
            },
        ]);
        for (const [, init] of fetch.mock.calls) expect(init.credentials).toBe('include');

        expect(onSubscribed).toHaveBeenCalledTimes(1);
        expect(onSubscribed).toHaveBeenCalledWith(subscription());
        // The wallet is the transaction's first signer here: its signature is the receipt.
        const receipt = within(dialog).getByRole('link', { name: 'View' });
        expect(receipt.getAttribute('href')).toBe(
            `https://explorer.solana.com/tx/${base58(wallet.signature)}`,
        );

        click('Done');
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
        expect(button().getAttribute('data-mesub-state')).toBe('subscribed');
        expect((button() as HTMLButtonElement).disabled).toBe(true);
        expect(document.querySelector('[data-mesub-receipt]')?.textContent).toMatch(
            /^Next charge /,
        );
    });

    it("says the plan's end date before anything is signed", async () => {
        const ends = new Date(Date.now() + 200 * 24 * 3_600_000).toISOString();
        setup({ overrides: { 'GET /plans/pro': () => json(200, { ...plan, ends_at: ends }) } });

        fireEvent.click(button());
        const dialog = await screen.findByRole('dialog');
        // Always with its time, in UTC, however far away it is.
        expect(await within(dialog).findByText(`Ends on ${planEnd(ends)}`)).toBeTruthy();
        expect(planEnd(ends)).toMatch(/, \d{2}:\d{2} UTC$/);

        fireEvent.click(
            await within(dialog).findByRole('button', { name: 'Continue with a wallet' }),
        );
        fireEvent.click(await within(dialog).findByRole('button', { name: 'Fake Wallet' }));
        await within(dialog).findByRole('button', { name: 'Sign and pay 2 USDC' });
        expect(within(dialog).getByText('Plan ends')).toBeTruthy();
        expect(within(dialog).getByText(planEnd(ends)!)).toBeTruthy();
        // The plan outlives the next period: that charge is still announced.
        expect(within(dialog).getByText('Next charge')).toBeTruthy();
    });

    // Mesub-io/backend#742: Mesub pays the fee in SOL, the wallet pays it back in the token.
    it('shows the network fee in the token when Mesub pays it, and none otherwise', async () => {
        const sponsored = prepared();
        sponsored.costs = {
            rent: { subscription: '0', authority: null, total: '0' },
            fee: { signatures: 2, per_signature: '0', priority: '0', total: '0' },
            total: '0',
            rent_fronted: { subscription: '2039280', authority: '1500000', total: '3539280' },
            token_fee: {
                amount: '10000',
                mint: plan.mint,
                symbol: 'USDC',
                decimals: 6,
            },
        };
        setup({ overrides: { 'POST /subscriptions': () => json(201, sponsored) } });

        const dialog = await toReview();

        const row = within(dialog).getByText('Network fee').parentElement!;
        expect(within(row).getByText('0.01 USDC')).toBeTruthy();
    });

    it('shows no network fee row on a subscribe the wallet pays in SOL', async () => {
        setup();

        const dialog = await toReview();

        expect(within(dialog).queryByText('Network fee')).toBeNull();
    });

    it('announces no next charge when the plan ends before it', async () => {
        // A period is 72 hours: the plan ends in 24.
        const ends = new Date(Date.now() + 24 * 3_600_000).toISOString();
        setup({ overrides: { 'GET /plans/pro': () => json(200, { ...plan, ends_at: ends }) } });

        fireEvent.click(button());
        const dialog = await screen.findByRole('dialog');
        fireEvent.click(
            await within(dialog).findByRole('button', { name: 'Continue with a wallet' }),
        );
        fireEvent.click(await within(dialog).findByRole('button', { name: 'Fake Wallet' }));
        await within(dialog).findByRole('button', { name: 'Sign and pay 2 USDC' });
        // The end of the plan is the end of the access: said as that.
        expect(within(dialog).getByText('Access until')).toBeTruthy();
        expect(within(dialog).queryByText('Plan ends')).toBeNull();
        expect(within(dialog).queryByText('Next charge')).toBeNull();
    });

    it("signs for the provider's chain", async () => {
        const { wallet } = setup({ chain: 'solana:mainnet' });

        await toReview();
        sign();
        await screen.findByRole('heading', { name: 'You are subscribed' });

        expect(wallet.signTransaction.mock.calls[0]![0]!.chain).toBe('solana:mainnet');
        expect(screen.getByRole('link', { name: 'View' }).getAttribute('href')).not.toContain(
            'cluster',
        );
    });

    it('shows no receipt link when the wallet is not the first signer', async () => {
        const { wallet } = setup();
        // Mesub pays the fee: its slot comes first, and is still empty.
        wallet.signTransaction.mockImplementationOnce(async () => [
            { signedTransaction: Uint8Array.from([2, ...new Uint8Array(64), ...TX_BYTES]) },
        ]);

        await toReview();
        sign();
        await screen.findByRole('heading', { name: 'You are subscribed' });

        expect(screen.queryByRole('link', { name: 'View' })).toBeNull();
    });

    it('follows the dialog on the button, and goes back to idle when it is closed', async () => {
        const { wallet } = setup();
        let release!: () => void;
        wallet.signMessage.mockImplementationOnce(
            () =>
                new Promise(
                    (resolve) =>
                        (release = () =>
                            resolve([
                                { signedMessage: new Uint8Array(), signature: wallet.signature },
                            ])),
                ),
        );

        expect(button().getAttribute('data-mesub-state')).toBe('idle');
        const dialog = await toReview();
        expect(button().getAttribute('data-mesub-state')).toBe('open');

        sign();
        await within(dialog).findByRole('heading', { name: 'Sign the terms in Fake Wallet' });
        expect(dialog.getAttribute('data-mesub-step')).toBe('approve');
        const under = document.querySelector('[data-mesub-subscribe]')!;
        expect(under.getAttribute('data-mesub-state')).toBe('signing');
        expect(under.getAttribute('aria-busy')).toBe('true');

        fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
        expect(button().getAttribute('data-mesub-state')).toBe('idle');

        // The wallet answers once the dialog is gone: nothing is signed further, nothing sent.
        await act(async () => release());
        expect(wallet.signTransaction).not.toHaveBeenCalled();
    });
});

describe('a plan that ends before a second charge', () => {
    const HOUR = 3_600_000;
    const from = (ms: number) => new Date(Date.now() + ms).toISOString();
    // A period is 72 hours.
    const SOON = 24 * HOUR;
    const LATER = 200 * 24 * HOUR;

    /** The plan ending `endsIn` from now, and the terms Mesub wrote for it. */
    function ending(endsIn: number, single: boolean | null) {
        const ends = from(endsIn);
        const mounted = setup({
            overrides: {
                'GET /plans/pro': () => json(200, { ...plan, ends_at: ends }),
                ...(single !== null && {
                    'POST /subscriptions': () =>
                        json(201, {
                            ...prepared(),
                            terms: { ...prepared().terms, message: endingTerms(single) },
                        }),
                }),
                'POST /subscriptions/sub_1/submit': () =>
                    json(201, {
                        subscription: subscription(
                            // The server announces no charge either, and access stops with the plan.
                            single ? { next_charge_at: null, access_until: ends } : {},
                        ),
                    }),
            },
        });
        return { ...mounted, ends };
    }

    const cadenceOf = (dialog: HTMLElement) =>
        dialog.querySelector('[data-mesub-price] span')?.textContent;

    it('prices the plan once, and says how long the access runs', async () => {
        ending(SOON, null);

        fireEvent.click(button());
        const dialog = await screen.findByRole('dialog');
        await within(dialog).findByRole('heading', { name: 'Pro' });

        expect(cadenceOf(dialog)).toBe('once');
        expect(within(dialog).queryByText(/^every /)).toBeNull();
        expect(dialog.querySelector('[data-mesub-ends]')?.textContent).toMatch(
            /^Access until [A-Z][a-z]{2} \d{1,2}, \d{4}, \d{2}:\d{2} UTC, when the plan ends\. Nothing more is charged\.$/,
        );
    });

    it.each([
        ['a minute past one period', 72 * HOUR + 60_000, 'every 3 days'],
        ['a minute short of one period', 72 * HOUR - 60_000, 'once'],
    ])('reads the plan alone before the terms exist: ending %s', async (_, endsIn, said) => {
        ending(endsIn, null);

        fireEvent.click(button());
        const dialog = await screen.findByRole('dialog');
        await within(dialog).findByRole('heading', { name: 'Pro' });

        expect(cadenceOf(dialog)).toBe(said);
    });

    it('reviews it as one charge: no next one, access until the end, and no cancelling', async () => {
        ending(SOON, true);
        const dialog = await toReview();

        expect(cadenceOf(dialog)).toBe('once');
        expect(within(dialog).queryByText('Next charge')).toBeNull();
        expect(within(dialog).queryByText('Plan ends')).toBeNull();
        expect(within(dialog).getByText('Access until')).toBeTruthy();
        expect(dialog.querySelector('[data-mesub-footnote]')?.textContent).toBe(
            'Two approvals in Fake Wallet: the terms, then the payment. Nothing more is charged.',
        );
    });

    it('reviews a plan that outlives the next period as before', async () => {
        ending(LATER, false);
        const dialog = await toReview();

        expect(cadenceOf(dialog)).toBe('every 3 days');
        expect(within(dialog).getByText('Next charge')).toBeTruthy();
        expect(within(dialog).getByText('Plan ends')).toBeTruthy();
        expect(dialog.querySelector('[data-mesub-footnote]')?.textContent).toBe(
            'Two approvals in Fake Wallet: the terms, then the payment. Cancel anytime.',
        );
    });

    it('lists the long lines of the terms as rows, the single charge said once', async () => {
        ending(SOON, true);
        const dialog = await toReview();

        const terms = dialog.querySelector<HTMLElement>('[data-mesub-terms]')!;
        const rows = [...terms.querySelectorAll('[data-mesub-row]')].map((each) => [
            each.querySelector('dt')?.textContent,
            each.querySelector('dd')?.textContent,
        ]);
        expect(rows).toEqual([
            ['Single charge', '2 USDC now, in full'],
            [
                'Access',
                'until the plan ends on 2026-12-01, even if the period paid for is not over',
            ],
            ['No further charge', 'the plan ends on 2026-12-01'],
            ['Subscription', 'Pro, from Fraise'],
            ['Token', 'USDC'],
        ]);
    });

    it('lists the last charge and the end of access of a plan charged again', async () => {
        ending(LATER, false);
        const dialog = await toReview();

        const terms = dialog.querySelector<HTMLElement>('[data-mesub-terms]')!;
        expect(within(terms).getByText('Last charge').nextElementSibling?.textContent).toBe(
            '2 USDC, in full, for the last period that starts before the plan ends',
        );
        expect(within(terms).getByText('Access').nextElementSibling?.textContent).toBe(
            'stops when the plan ends on 2026-12-01, even if the last period paid for is not over',
        );
    });

    it.each([
        [true, SOON, 'Step 2 of 2: 2 USDC now, a single charge.'],
        [false, LATER, 'Step 2 of 2: 2 USDC now, then 2 USDC every 3 days.'],
    ])('words the second approval (single: %s)', async (single, endsIn, said) => {
        const { wallet } = ending(endsIn, single);
        wallet.signTransaction.mockImplementationOnce(() => new Promise(() => undefined));
        const dialog = await toReview();

        sign();
        expect(
            await within(dialog).findByRole('heading', {
                name: 'Approve the payment in Fake Wallet',
            }),
        ).toBeTruthy();
        expect(within(dialog).getByText(/^Step 2 of 2/).textContent).toBe(said);
    });

    it('writes the receipt of one charge: no next one, and when the access ends', async () => {
        ending(SOON, true);
        const dialog = await toReview();

        sign();
        await within(dialog).findByRole('heading', { name: 'You are subscribed' });

        expect(within(dialog).getByText('Pro, 2 USDC once')).toBeTruthy();
        expect(within(dialog).queryByText(/every/)).toBeNull();
        expect(within(dialog).queryByText('Next charge')).toBeNull();
        expect(within(dialog).getByText('Access until')).toBeTruthy();
    });

    it('writes the receipt of a plan charged again as before', async () => {
        ending(LATER, false);
        const dialog = await toReview();

        sign();
        await within(dialog).findByRole('heading', { name: 'You are subscribed' });

        expect(within(dialog).getByText('Pro, 2 USDC every 3 days')).toBeTruthy();
        expect(within(dialog).getByText('Next charge')).toBeTruthy();
        expect(within(dialog).queryByText('Access until')).toBeNull();
    });

    it('goes by the terms once they exist, when the plan read otherwise', async () => {
        // A minute past one period when the plan was read: single by the time Mesub wrote the terms.
        const { wallet } = ending(72 * HOUR + 60_000, true);
        // The wallet holds the transaction until told: the second approval stays up.
        let approve = () => {};
        wallet.signTransaction.mockImplementationOnce(
            (...inputs) =>
                new Promise((resolve) => {
                    approve = () =>
                        resolve(
                            inputs.map((input) => ({
                                signedTransaction: signedBy(wallet.signature, input.transaction),
                            })),
                        );
                }),
        );

        fireEvent.click(button());
        const dialog = await screen.findByRole('dialog');
        await within(dialog).findByRole('heading', { name: 'Pro' });
        expect(cadenceOf(dialog)).toBe('every 3 days');

        click('Continue with a wallet');
        fireEvent.click(await within(dialog).findByRole('button', { name: 'Fake Wallet' }));
        await within(dialog).findByRole('button', { name: 'Sign and pay 2 USDC' });
        expect(cadenceOf(dialog)).toBe('once');
        expect(within(dialog).queryByText('Next charge')).toBeNull();

        sign();
        expect((await within(dialog).findByText(/^Step 2 of 2/)).textContent).toBe(
            'Step 2 of 2: 2 USDC now, a single charge.',
        );
        approve();
        await within(dialog).findByRole('heading', { name: 'You are subscribed' });
        expect(within(dialog).getByText('Pro, 2 USDC once')).toBeTruthy();
        expect(within(dialog).queryByText('Next charge')).toBeNull();
    });

    it('goes by the terms the other way too, and dates no charge past the end', async () => {
        // Read as single from the plan, while the terms signed say it is charged again.
        ending(SOON, false);

        fireEvent.click(button());
        const dialog = await screen.findByRole('dialog');
        await within(dialog).findByRole('heading', { name: 'Pro' });
        expect(cadenceOf(dialog)).toBe('once');

        click('Continue with a wallet');
        fireEvent.click(await within(dialog).findByRole('button', { name: 'Fake Wallet' }));
        await within(dialog).findByRole('button', { name: 'Sign and pay 2 USDC' });
        expect(cadenceOf(dialog)).toBe('every 3 days');
        expect(within(dialog).getByText('Plan ends')).toBeTruthy();
        // One period from now falls after the end: not a date to print.
        expect(within(dialog).queryByText('Next charge')).toBeNull();
    });
});

/** The colour that marks each wallet's own logo, read from the icon in a link. */
function logoOf(link: HTMLElement): string {
    const src = link.querySelector('img')!.getAttribute('src')!;
    const svg = atob(src.replace('data:image/svg+xml;base64,', ''));
    return /fill="(#[0-9A-F]{6})"/.exec(svg)![1]!;
}

describe('the wallet', () => {
    it('offers Phantom and Solflare when none is installed', async () => {
        const { fetch } = setup({ wallet: false });

        const dialog = await toWallets();

        expect(
            within(dialog).getByRole('heading', { name: 'No Solana wallet found' }),
        ).toBeTruthy();
        expect(
            within(dialog)
                .getByRole('link', { name: /Phantom/ })
                .getAttribute('href'),
        ).toBe('https://phantom.com');
        expect(within(dialog).queryByText('Open this page in your wallet.')).toBeNull();
        // The real logos, Phantom's purple and Solflare's yellow, decorative beside the name.
        expect(logoOf(within(dialog).getByRole('link', { name: /Phantom/ }))).toBe('#AB9FF2');
        expect(logoOf(within(dialog).getByRole('link', { name: /Solflare/ }))).toBe('#FFEF46');
        expect(
            within(dialog)
                .getByRole('link', { name: /Phantom/ })
                .querySelector('img')!.alt,
        ).toBe('');
        expect(within(dialog).getByRole('button', { name: 'Reload' })).toBeTruthy();
        expect(made(fetch)).toEqual(['GET /plans/pro']);
    });

    describe('on a phone', () => {
        const IPHONE =
            'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
        beforeEach(() => {
            vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(IPHONE);
        });
        afterEach(() => {
            vi.restoreAllMocks();
        });

        const encoded = (url: string) => encodeURIComponent(url);

        it('offers to open this page in Phantom or Solflare, not to install one', async () => {
            setup({ wallet: false });
            const page = window.location.href;
            const origin = window.location.origin;

            const dialog = await toWallets();

            expect(
                within(dialog).getByRole('heading', { name: 'No Solana wallet found' }),
            ).toBeTruthy();
            expect(within(dialog).getByText('Open this page in your wallet.')).toBeTruthy();
            expect(
                within(dialog)
                    .getByRole('link', { name: /Phantom/ })
                    .getAttribute('href'),
            ).toBe(`https://phantom.com/ul/browse/${encoded(page)}?ref=${encoded(origin)}`);
            expect(
                within(dialog)
                    .getByRole('link', { name: /Solflare/ })
                    .getAttribute('href'),
            ).toBe(`https://solflare.com/ul/v1/browse/${encoded(page)}?ref=${encoded(origin)}`);
            expect(
                within(dialog).getByText('No wallet yet? The button takes you to the app.'),
            ).toBeTruthy();
            expect(within(dialog).queryByText('Install')).toBeNull();
            expect(logoOf(within(dialog).getByRole('link', { name: /Phantom/ }))).toBe('#AB9FF2');
            expect(logoOf(within(dialog).getByRole('link', { name: /Solflare/ }))).toBe('#FFEF46');
            expect(within(dialog).queryByRole('button', { name: 'Reload' })).toBeNull();
        });

        it('reopens the page the merchant names', async () => {
            setup({ wallet: false, openInWalletUrl: '/pricing?plan=pro' });
            const origin = window.location.origin;

            const dialog = await toWallets();

            expect(
                within(dialog)
                    .getByRole('link', { name: /Phantom/ })
                    .getAttribute('href'),
            ).toBe(
                `https://phantom.com/ul/browse/${encoded(`${origin}/pricing?plan=pro`)}?ref=${encoded(origin)}`,
            );
        });

        it('lists the wallet when the in-app browser has one', async () => {
            setup();

            const dialog = await toWallets();

            expect(await within(dialog).findByRole('button', { name: 'Fake Wallet' })).toBeTruthy();
            expect(within(dialog).queryByRole('link', { name: /Phantom/ })).toBeNull();
        });
    });

    it.each([
        ['solana:signMessage', 'Old Wallet cannot sign a message.'],
        ['solana:signTransaction', 'Old Wallet cannot sign a transaction without sending it.'],
    ])(
        'says what a wallet without %s cannot do, and offers nothing to sign',
        async (feature, said) => {
            const { fetch, wallet } = setup({ wallet: { name: 'Old Wallet', without: [feature] } });

            const dialog = await toWallets();

            expect(
                within(dialog).getByRole('heading', { name: 'This wallet cannot do it' }),
            ).toBeTruthy();
            expect(within(dialog).getByRole('alert').textContent).toBe(said);
            expect(within(dialog).queryByRole('button', { name: 'Old Wallet' })).toBeNull();
            expect(wallet.connect).not.toHaveBeenCalled();
            expect(made(fetch)).toEqual(['GET /plans/pro']);
        },
    );

    it('lists the wallets that can, and names the one that cannot', async () => {
        setup({ wallet: { name: 'Old Wallet', without: ['solana:signTransaction'] } });
        registerWallet({ name: 'Good Wallet' });

        const dialog = await toWallets();

        expect(await within(dialog).findByRole('button', { name: 'Good Wallet' })).toBeTruthy();
        expect(within(dialog).queryByRole('button', { name: 'Old Wallet' })).toBeNull();
        expect(within(dialog).getByRole('note').textContent).toBe(
            'Old Wallet cannot sign a transaction without sending it.',
        );
    });

    it('leaves out a wallet that is not on Solana', async () => {
        setup({ wallet: { name: 'Eth Wallet', chains: ['eip155:1'] } });

        const dialog = await toWallets();

        expect(
            within(dialog).getByRole('heading', { name: 'No Solana wallet found' }),
        ).toBeTruthy();
    });

    it('shows the refusal to connect, and prepares nothing', async () => {
        const { fetch, wallet } = setup();
        wallet.connect.mockRejectedValueOnce(new Error('User rejected the request.'));

        const dialog = await toWallets();
        fireEvent.click(await within(dialog).findByRole('button', { name: 'Fake Wallet' }));

        expect(
            await within(dialog).findByRole('heading', { name: 'Request rejected' }),
        ).toBeTruthy();
        expect(within(dialog).getByRole('alert').textContent).toBe(
            'Fake Wallet said: User rejected the request.',
        );
        expect(made(fetch)).toEqual(['GET /plans/pro']);

        // Try again asks the same wallet, and carries on.
        click('Try again');
        await within(dialog).findByRole('button', { name: 'Sign and pay 2 USDC' });
        expect(wallet.connect).toHaveBeenCalledTimes(2);
    });

    it('says so when the wallet shares no Solana account', async () => {
        const { wallet } = setup();
        wallet.connect.mockResolvedValueOnce({ accounts: [] });

        const dialog = await toWallets();
        fireEvent.click(await within(dialog).findByRole('button', { name: 'Fake Wallet' }));

        expect((await within(dialog).findByRole('alert')).textContent).toBe(
            'Fake Wallet shared no Solana account.',
        );
    });

    it('marks the wallet used last', async () => {
        setup();
        registerWallet({ name: 'Second Wallet' });

        let dialog = await toReview('Second Wallet');
        fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

        dialog = await toWallets();
        const row = await within(dialog).findByRole('button', { name: /Second Wallet/ });
        expect(within(row).getByText('Last used')).toBeTruthy();
    });

    it('never disconnects the wallet, whatever happens', async () => {
        const { wallet } = setup();
        wallet.signMessage.mockRejectedValueOnce(new Error('no'));

        const dialog = await toReview();
        sign();
        await within(dialog).findByRole('heading', { name: 'Terms not signed' });
        fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));

        expect(wallet.disconnect).not.toHaveBeenCalled();
    });
});

describe('the two signatures', () => {
    it('stops when the wallet refuses the terms: nothing charged, nothing submitted', async () => {
        const { fetch, wallet, onSubscribed } = setup();
        wallet.signMessage.mockRejectedValueOnce(new Error('User rejected the request.'));

        const dialog = await toReview();
        sign();

        expect(
            await within(dialog).findByRole('heading', { name: 'Terms not signed' }),
        ).toBeTruthy();
        expect(within(dialog).getByRole('alert').textContent).toBe(
            'Fake Wallet said: User rejected the request.',
        );
        expect(within(dialog).getByText('Nothing was charged.')).toBeTruthy();
        expect(wallet.signTransaction).not.toHaveBeenCalled();
        expect(made(fetch)).toEqual(['GET /plans/pro', 'POST /subscriptions']);
        expect(onSubscribed).not.toHaveBeenCalled();

        // Try again asks the server anew, and shows what it costs again before signing.
        click('Try again');
        await within(dialog).findByRole('button', { name: 'Sign and pay 2 USDC' });
        expect(bodies(fetch, 'POST /subscriptions')).toHaveLength(2);
        sign();
        expect(
            await within(dialog).findByRole('heading', { name: 'You are subscribed' }),
        ).toBeTruthy();
    });

    it('stops when the wallet refuses the transaction, after the terms', async () => {
        const { fetch, wallet } = setup();
        wallet.signTransaction.mockRejectedValueOnce(new Error('Window closed.'));

        const dialog = await toReview();
        sign();

        expect(
            await within(dialog).findByRole('heading', { name: 'Transaction not signed' }),
        ).toBeTruthy();
        expect(within(dialog).getByRole('alert').textContent).toBe(
            'Fake Wallet said: Window closed.',
        );
        expect(within(dialog).getByText('Nothing was charged.')).toBeTruthy();
        expect(wallet.signMessage).toHaveBeenCalledTimes(1);
        expect(made(fetch)).not.toContain('POST /subscriptions/sub_1/submit');
    });

    it('stops when the wallet answers nothing', async () => {
        const { fetch, wallet } = setup();
        wallet.signTransaction.mockResolvedValueOnce([]);

        const dialog = await toReview();
        sign();

        expect((await within(dialog).findByRole('alert')).textContent).toBe(
            'Fake Wallet returned no transaction.',
        );
        expect(made(fetch)).not.toContain('POST /subscriptions/sub_1/submit');
    });

    it('asks the server again rather than sign terms that expired', async () => {
        let asked = 0;
        const { fetch, wallet } = setup({
            overrides: {
                // The first terms are already past their life when the review is read.
                'POST /subscriptions': () => json(201, prepared(asked++ === 0 ? -1000 : 600_000)),
            },
        });

        const dialog = await toReview();
        sign();

        expect(
            await within(dialog).findByText(
                'The terms had expired. These are fresh: check them again.',
            ),
        ).toBeTruthy();
        expect(wallet.signMessage).not.toHaveBeenCalled();
        expect(bodies(fetch, 'POST /subscriptions')).toEqual([
            { plan: 'pro', wallet: WALLET, features: CLIENT_FEATURES },
            { plan: 'pro', wallet: WALLET, features: CLIENT_FEATURES },
        ]);

        sign();
        expect(
            await within(dialog).findByRole('heading', { name: 'You are subscribed' }),
        ).toBeTruthy();
        expect(wallet.signMessage).toHaveBeenCalledTimes(1);
    });

    it('asks again when the terms expire while the wallet shows them', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        const { fetch, wallet } = setup({
            overrides: { 'POST /subscriptions': () => json(201, prepared(60_000)) },
        });
        wallet.signMessage.mockImplementationOnce(async () => {
            // The subscriber took two minutes to approve.
            vi.setSystemTime(Date.now() + 120_000);
            return [{ signedMessage: new Uint8Array(), signature: wallet.signature }];
        });

        const dialog = await toReview();
        sign();

        expect(
            await within(dialog).findByText(
                'The terms had expired. These are fresh: check them again.',
            ),
        ).toBeTruthy();
        // Stale terms never reach the transaction, nor the server.
        expect(wallet.signTransaction).not.toHaveBeenCalled();
        expect(made(fetch)).not.toContain('POST /subscriptions/sub_1/submit');
        expect(bodies(fetch, 'POST /subscriptions')).toHaveLength(2);
    });

    it('prepares and signs once on a double click', async () => {
        const { fetch, wallet } = setup();

        const dialog = await toWallets();
        const row = await within(dialog).findByRole('button', { name: 'Fake Wallet' });
        fireEvent.click(row);
        fireEvent.click(row);
        const pay = await within(dialog).findByRole('button', { name: 'Sign and pay 2 USDC' });
        expect(bodies(fetch, 'POST /subscriptions')).toHaveLength(1);

        fireEvent.click(pay);
        fireEvent.click(pay);
        await within(dialog).findByRole('heading', { name: 'You are subscribed' });

        expect(wallet.signMessage).toHaveBeenCalledTimes(1);
        expect(wallet.signTransaction).toHaveBeenCalledTimes(1);
        expect(bodies(fetch, 'POST /subscriptions')).toHaveLength(1);
        expect(bodies(fetch, 'POST /subscriptions/sub_1/submit')).toHaveLength(1);
    });

    it('opens one checkout on a double click of the button', async () => {
        const { fetch } = setup();

        fireEvent.click(button());
        fireEvent.click(button());
        await screen.findByRole('button', { name: 'Continue with a wallet' });

        expect(screen.getAllByRole('dialog')).toHaveLength(1);
        expect(made(fetch)).toEqual(['GET /plans/pro']);
    });
});

describe("what the merchant's server answers", () => {
    it('says to sign in on the site on a 401, and offers nothing to sign', async () => {
        const { fetch, wallet } = setup({
            overrides: {
                'POST /subscriptions': () => refusal(401, 'unauthenticated', 'Sign in first.'),
            },
        });

        const dialog = await toWallets();
        fireEvent.click(await within(dialog).findByRole('button', { name: 'Fake Wallet' }));

        expect(await within(dialog).findByRole('heading', { name: 'Sign in first' })).toBeTruthy();
        expect(within(dialog).getByRole('alert').textContent).toBe(
            'You are not signed in on this site. Sign in here first, then subscribe again.',
        );
        expect(within(dialog).queryByRole('button', { name: /Sign and pay|Try again/ })).toBeNull();
        expect(wallet.signMessage).not.toHaveBeenCalled();
        expect(wallet.signTransaction).not.toHaveBeenCalled();
        expect(made(fetch)).toEqual(['GET /plans/pro', 'POST /subscriptions']);

        fireEvent.click(within(dialog).getAllByRole('button', { name: 'Close' })[1]!);
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    });

    it("shows Mesub's own words on a 409, written for a person", async () => {
        const { wallet } = setup({
            overrides: {
                'POST /subscriptions': () =>
                    refusal(409, 'already_subscribed', 'This wallet is already subscribed to Pro.'),
            },
        });

        const dialog = await toWallets();
        fireEvent.click(await within(dialog).findByRole('button', { name: 'Fake Wallet' }));

        expect(
            await within(dialog).findByRole('heading', { name: 'Cannot subscribe' }),
        ).toBeTruthy();
        expect(within(dialog).getByRole('alert').textContent).toBe(
            'This wallet is already subscribed to Pro.',
        );
        expect(within(dialog).queryByRole('button', { name: 'Try again' })).toBeNull();
        expect(wallet.signMessage).not.toHaveBeenCalled();
    });

    it('offers to try again when a return is refused while its period turns', async () => {
        const { wallet } = setup({
            overrides: {
                'POST /subscriptions': () =>
                    refusal(
                        409,
                        'comeback_period_rolling',
                        "This subscription's billing period is turning. Ask again in 150 seconds.",
                        { 'Retry-After': '150' },
                    ),
            },
        });

        const dialog = await toWallets();
        fireEvent.click(await within(dialog).findByRole('button', { name: 'Fake Wallet' }));

        expect(await within(dialog).findByRole('heading', { name: 'Almost there' })).toBeTruthy();
        expect(within(dialog).getByRole('alert').textContent).toBe(
            'Your billing period is turning over. Try again in 150 seconds.',
        );
        expect(within(dialog).getByRole('button', { name: 'Try again' })).toBeTruthy();
        expect(wallet.signMessage).not.toHaveBeenCalled();
    });

    it('asks for another wallet on a 403', async () => {
        setup({
            overrides: {
                'POST /subscriptions': () =>
                    refusal(403, 'wallet_mismatch', 'Connect the wallet you signed in with.'),
            },
        });

        const dialog = await toWallets();
        fireEvent.click(await within(dialog).findByRole('button', { name: 'Fake Wallet' }));

        expect(await within(dialog).findByRole('heading', { name: 'Wrong wallet' })).toBeTruthy();
        expect(within(dialog).getByRole('alert').textContent).toBe(
            'Connect the wallet you signed in with.',
        );
        click('Use another wallet');
        expect(await within(dialog).findByRole('button', { name: /Fake Wallet/ })).toBeTruthy();
    });

    it('says how long to wait on a 429', async () => {
        setup({
            overrides: {
                'POST /subscriptions': () =>
                    refusal(429, 'rate_limited', 'Slow down.', { 'Retry-After': '30' }),
            },
        });

        const dialog = await toWallets();
        fireEvent.click(await within(dialog).findByRole('button', { name: 'Fake Wallet' }));

        expect((await within(dialog).findByRole('alert')).textContent).toBe(
            'Try again in 30 seconds.',
        );
    });

    it('says how long to wait on a busy 503', async () => {
        setup({
            overrides: {
                'POST /subscriptions': () =>
                    refusal(503, 'unavailable', 'Busy.', { 'Retry-After': '2' }),
            },
        });

        const dialog = await toWallets();
        fireEvent.click(await within(dialog).findByRole('button', { name: 'Fake Wallet' }));

        expect(await within(dialog).findByRole('heading', { name: 'Busy right now' })).toBeTruthy();
        expect(within(dialog).getByRole('alert').textContent).toBe(
            'Too many requests at once. Try again in 2 seconds.',
        );
    });

    it('closes on a plan that does not exist', async () => {
        const { fetch } = setup({
            overrides: { 'GET /plans/pro': () => refusal(404, 'plan_not_found', 'No such plan.') },
        });

        fireEvent.click(button());
        const dialog = await screen.findByRole('dialog');

        expect(await within(dialog).findByRole('heading', { name: 'Plan not found' })).toBeTruthy();
        expect(within(dialog).getByRole('alert').textContent).toBe('No such plan.');
        expect(within(dialog).queryByRole('button', { name: 'Continue with a wallet' })).toBeNull();
        expect(made(fetch)).toEqual(['GET /plans/pro']);
    });

    it('offers no wallet for a plan that takes no new subscribers', async () => {
        setup({ overrides: { 'GET /plans/pro': () => json(200, { ...plan, available: false }) } });

        fireEvent.click(button());
        const dialog = await screen.findByRole('dialog');

        expect(await within(dialog).findByRole('heading', { name: 'Plan closed' })).toBeTruthy();
        expect(within(dialog).queryByRole('button', { name: 'Continue with a wallet' })).toBeNull();
    });

    it('reads the plan again after a network failure', async () => {
        let failed = false;
        const { fetch } = setup({
            overrides: {
                'GET /plans/pro': () => {
                    if (failed) return json(200, plan);
                    failed = true;
                    throw new TypeError('Failed to fetch');
                },
            },
        });

        fireEvent.click(button());
        const dialog = await screen.findByRole('dialog');

        expect(await within(dialog).findByRole('heading', { name: 'No answer' })).toBeTruthy();
        expect(within(dialog).getByRole('alert').textContent).toBe('Could not reach the server.');
        click('Try again');
        expect(await within(dialog).findByRole('heading', { name: 'Pro' })).toBeTruthy();
        expect(made(fetch)).toEqual(['GET /plans/pro', 'GET /plans/pro']);
    });

    it('offers to try again when preparing fails on the network', async () => {
        let failed = false;
        const { wallet } = setup({
            overrides: {
                'POST /subscriptions': () => {
                    if (failed) return json(201, prepared());
                    failed = true;
                    throw new TypeError('Failed to fetch');
                },
            },
        });

        const dialog = await toWallets();
        fireEvent.click(await within(dialog).findByRole('button', { name: 'Fake Wallet' }));

        expect(await within(dialog).findByRole('heading', { name: 'No answer' })).toBeTruthy();
        expect(within(dialog).getByText('Nothing was charged.')).toBeTruthy();
        click('Try again');
        expect(
            await within(dialog).findByRole('button', { name: 'Sign and pay 2 USDC' }),
        ).toBeTruthy();
        // The wallet is not asked to connect again.
        expect(wallet.connect).toHaveBeenCalledTimes(1);
    });

    it('gives up on preparing after 15 seconds', async () => {
        setup({ overrides: { 'POST /subscriptions': never } });

        const dialog = await toWallets();
        const row = await within(dialog).findByRole('button', { name: 'Fake Wallet' });
        vi.useFakeTimers();
        fireEvent.click(row);
        await act(async () => {
            await vi.advanceTimersByTimeAsync(15_000);
        });
        vi.useRealTimers();

        expect(await within(dialog).findByRole('heading', { name: 'No answer' })).toBeTruthy();
        expect(within(dialog).getByRole('alert').textContent).toBe('No answer within 15 seconds.');
        expect(within(dialog).getByText('Nothing was charged.')).toBeTruthy();
    });
});

describe('submit', () => {
    it('says nothing landed when Mesub gives a reason, and nothing was charged', async () => {
        const { onSubscribed } = setup({
            overrides: {
                'POST /subscriptions/sub_1/submit': () =>
                    json(201, {
                        subscription: subscription({ status: 'pending', access: false }),
                        reason: 'The wallet lacks 2 USDC to pay the first period.',
                    }),
            },
        });

        const dialog = await toReview();
        sign();

        expect(
            await within(dialog).findByRole('heading', { name: 'Payment did not go through' }),
        ).toBeTruthy();
        expect(within(dialog).getByRole('alert').textContent).toBe(
            'The wallet lacks 2 USDC to pay the first period.',
        );
        expect(within(dialog).getByText('Nothing was charged.')).toBeTruthy();
        expect(onSubscribed).not.toHaveBeenCalled();
        expect(
            document.querySelector('[data-mesub-subscribe]')!.getAttribute('data-mesub-state'),
        ).toBe('open');
    });

    it("shows Mesub's refusal of what was signed", async () => {
        setup({
            overrides: {
                'POST /subscriptions/sub_1/submit': () =>
                    refusal(409, 'transaction_refused', 'The network refused that transaction.'),
            },
        });

        const dialog = await toReview();
        sign();

        expect(
            await within(dialog).findByRole('heading', { name: 'Could not subscribe' }),
        ).toBeTruthy();
        expect(within(dialog).getByRole('alert').textContent).toBe(
            'The network refused that transaction.',
        );
        expect(within(dialog).getByText('Nothing was charged.')).toBeTruthy();
        expect(within(dialog).getByRole('button', { name: 'Try again' })).toBeTruthy();
    });

    it('waits 90 seconds for the chain, then offers to check again without signing twice', async () => {
        let hang = true;
        const { fetch, wallet, onSubscribed } = setup({
            overrides: {
                'POST /subscriptions/sub_1/submit': () =>
                    hang ? never() : json(201, { subscription: subscription() }),
            },
        });

        const dialog = await toReview();
        vi.useFakeTimers();
        sign();
        await act(async () => {
            await vi.advanceTimersByTimeAsync(89_000);
        });
        expect(within(dialog).getByRole('heading', { name: 'Confirming on Solana' })).toBeTruthy();
        await act(async () => {
            await vi.advanceTimersByTimeAsync(1_000);
        });
        vi.useRealTimers();

        expect(
            await within(dialog).findByRole('heading', { name: 'Still confirming' }),
        ).toBeTruthy();
        expect(within(dialog).getByText('Payment may be pending.')).toBeTruthy();
        expect(within(dialog).queryByText('Nothing was charged.')).toBeNull();
        // No way back to a second payment while this one may land.
        expect(within(dialog).queryByRole('button', { name: /Back|Try again/ })).toBeNull();

        hang = false;
        click('Check again');
        expect(
            await within(dialog).findByRole('heading', { name: 'You are subscribed' }),
        ).toBeTruthy();

        // The very same body, sent again: Mesub answers from what it already co-signed.
        const sent = bodies(fetch, 'POST /subscriptions/sub_1/submit');
        expect(sent).toHaveLength(2);
        expect(sent[1]).toEqual(sent[0]);
        expect(wallet.signMessage).toHaveBeenCalledTimes(1);
        expect(wallet.signTransaction).toHaveBeenCalledTimes(1);
        expect(onSubscribed).toHaveBeenCalledTimes(1);
    });

    it('treats a 502 as unknown: the payment may be pending', async () => {
        setup({
            overrides: {
                'POST /subscriptions/sub_1/submit': () =>
                    refusal(502, 'unavailable', 'Mesub did not answer.'),
            },
        });

        const dialog = await toReview();
        sign();

        expect(
            await within(dialog).findByRole('heading', { name: 'Still confirming' }),
        ).toBeTruthy();
        expect(within(dialog).getByText('Payment may be pending.')).toBeTruthy();
        expect(within(dialog).getByRole('button', { name: 'Check again' })).toBeTruthy();
    });

    it('waits out a busy 503 and sends the same submit once more, signing nothing again', async () => {
        let busy = true;
        const { fetch, wallet, onSubscribed } = setup({
            overrides: {
                'POST /subscriptions/sub_1/submit': () =>
                    busy
                        ? refusal(503, 'unavailable', 'Too many submits.', { 'Retry-After': '2' })
                        : json(201, { subscription: subscription() }),
            },
        });

        const dialog = await toReview();
        vi.useFakeTimers();
        sign();
        await act(async () => {
            await vi.advanceTimersByTimeAsync(0);
        });
        expect(within(dialog).getByRole('heading', { name: 'Confirming on Solana' })).toBeTruthy();
        expect(
            within(dialog).getByText('Busy right now: sending again in 2 seconds.'),
        ).toBeTruthy();
        expect(bodies(fetch, 'POST /subscriptions/sub_1/submit')).toHaveLength(1);

        busy = false;
        await act(async () => {
            await vi.advanceTimersByTimeAsync(1_900);
        });
        expect(bodies(fetch, 'POST /subscriptions/sub_1/submit')).toHaveLength(1);
        await act(async () => {
            await vi.advanceTimersByTimeAsync(100);
        });
        vi.useRealTimers();

        expect(
            await within(dialog).findByRole('heading', { name: 'You are subscribed' }),
        ).toBeTruthy();
        const sent = bodies(fetch, 'POST /subscriptions/sub_1/submit');
        expect(sent).toHaveLength(2);
        expect(sent[1]).toEqual(sent[0]);
        expect(wallet.signMessage).toHaveBeenCalledTimes(1);
        expect(wallet.signTransaction).toHaveBeenCalledTimes(1);
        expect(onSubscribed).toHaveBeenCalledTimes(1);
    });

    it('says how long to wait when still busy after the one retry, and checks the same submit', async () => {
        let busy = true;
        const { fetch, wallet } = setup({
            overrides: {
                'POST /subscriptions/sub_1/submit': () =>
                    busy
                        ? refusal(503, 'unavailable', 'Too many submits.', { 'Retry-After': '2' })
                        : json(201, { subscription: subscription() }),
            },
        });

        const dialog = await toReview();
        vi.useFakeTimers();
        sign();
        await act(async () => {
            await vi.advanceTimersByTimeAsync(2_000);
        });
        vi.useRealTimers();

        expect(await within(dialog).findByRole('heading', { name: 'Busy right now' })).toBeTruthy();
        expect(within(dialog).getByRole('alert').textContent).toBe(
            'Too many payments are being sent at once. Wait 2 seconds, then check again: the same payment is sent, never a second one.',
        );
        // Not said safe, nor a way to a second payment.
        expect(within(dialog).queryByText('Nothing was charged.')).toBeNull();
        expect(within(dialog).getByText('Payment may be pending.')).toBeTruthy();
        expect(within(dialog).queryByRole('button', { name: /Back|Try again/ })).toBeNull();
        expect(bodies(fetch, 'POST /subscriptions/sub_1/submit')).toHaveLength(2);

        busy = false;
        click('Check again');
        expect(
            await within(dialog).findByRole('heading', { name: 'You are subscribed' }),
        ).toBeTruthy();
        const sent = bodies(fetch, 'POST /subscriptions/sub_1/submit');
        expect(sent).toHaveLength(3);
        expect(new Set(sent.map((body) => JSON.stringify(body))).size).toBe(1);
        expect(wallet.signTransaction).toHaveBeenCalledTimes(1);
    });

    it('does not wait out a long busy 503 on its own', async () => {
        const { fetch } = setup({
            overrides: {
                'POST /subscriptions/sub_1/submit': () =>
                    refusal(503, 'unavailable', 'Too many submits.', { 'Retry-After': '30' }),
            },
        });

        const dialog = await toReview();
        sign();

        expect(await within(dialog).findByRole('heading', { name: 'Busy right now' })).toBeTruthy();
        expect(within(dialog).getByRole('alert').textContent).toMatch(/Wait 30 seconds/);
        expect(bodies(fetch, 'POST /subscriptions/sub_1/submit')).toHaveLength(1);
    });

    it('treats a 503 without a wait as unknown, as before', async () => {
        const { fetch } = setup({
            overrides: {
                'POST /subscriptions/sub_1/submit': () =>
                    refusal(503, 'unavailable', 'Mesub is unavailable.'),
            },
        });

        const dialog = await toReview();
        sign();

        expect(
            await within(dialog).findByRole('heading', { name: 'Still confirming' }),
        ).toBeTruthy();
        expect(bodies(fetch, 'POST /subscriptions/sub_1/submit')).toHaveLength(1);
    });

    it('sends nothing more once the dialog is closed during the wait', async () => {
        const { fetch } = setup({
            overrides: {
                'POST /subscriptions/sub_1/submit': () =>
                    refusal(503, 'unavailable', 'Too many submits.', { 'Retry-After': '2' }),
            },
        });

        const dialog = await toReview();
        vi.useFakeTimers();
        sign();
        await act(async () => {
            await vi.advanceTimersByTimeAsync(0);
        });
        fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
        await act(async () => {
            await vi.advanceTimersByTimeAsync(5_000);
        });
        vi.useRealTimers();

        expect(screen.queryByRole('dialog')).toBeNull();
        expect(bodies(fetch, 'POST /subscriptions/sub_1/submit')).toHaveLength(1);
    });

    it('still tells the merchant when the dialog was closed while confirming', async () => {
        let answer!: (response: Response) => void;
        const { onSubscribed } = setup({
            overrides: {
                'POST /subscriptions/sub_1/submit': () =>
                    new Promise<Response>((resolve) => (answer = resolve)),
                'GET /subscriptions/sub_1': () => json(200, { subscription: subscription() }),
            },
        });

        const dialog = await toReview();
        sign();
        await within(dialog).findByRole('heading', { name: 'Confirming on Solana' });
        fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

        await act(async () => answer(json(201, { subscription: subscription() })));
        await waitFor(() => expect(onSubscribed).toHaveBeenCalledWith(subscription()));
        // The button under it follows, though its dialog is gone.
        await waitFor(() => expect(button().getAttribute('data-mesub-state')).toBe('subscribed'));
    });
});

describe('a fresh transaction, once the terms are signed', () => {
    const SUBMIT = 'POST /subscriptions/sub_1/submit';
    const OTHER_TX = Uint8Array.from([9, 9, 9]);
    const THIRD_TX = Uint8Array.from([8, 8, 8]);
    const OTHER_TERMS = 'Mesub terms\nPlan: pro\nNonce: 43';
    const EXPIRED =
        'The transaction expired before it was sent. Nothing was charged: approve this one.';
    const expiredAtSubmit = () =>
        refusal(409, 'transaction_expired', 'The transaction expired before it was sent.');

    /** What the route answers: that transaction, and the terms signed unless others are named. */
    const built = (transaction: Uint8Array, terms = TERMS) =>
        json(201, {
            ...prepared(),
            transaction: base64(transaction),
            terms: { ...prepared().terms, message: terms },
        });

    /** Answers each call with the next response, the last one from then on. */
    function inTurn(...answers: (() => Response)[]): Handler {
        let call = 0;
        return () => answers[Math.min(call++, answers.length - 1)]!();
    }

    const transactionsSigned = (wallet: ReturnType<typeof registerWallet>) =>
        wallet.signTransaction.mock.calls.map(([input]) => input!.transaction);

    it('asks for it after the terms, saying what the widget can do, and has that one signed', async () => {
        const { fetch, wallet } = setup({ overrides: { [FRESH]: () => built(OTHER_TX) } });

        const dialog = await toReview();
        // Not while the terms are read: its 150 blocks would run out there.
        expect(made(fetch)).not.toContain(FRESH);
        sign();
        await within(dialog).findByRole('heading', { name: 'You are subscribed' });

        expect(bodies(fetch, FRESH)).toEqual([{ features: CLIENT_FEATURES }]);
        const asked = fetch.mock.invocationCallOrder[made(fetch).indexOf(FRESH)]!;
        expect(wallet.signMessage.mock.invocationCallOrder[0]).toBeLessThan(asked);
        expect(asked).toBeLessThan(wallet.signTransaction.mock.invocationCallOrder[0]!);
        // The one built first is never signed.
        expect(transactionsSigned(wallet)).toEqual([OTHER_TX]);
        expect(bodies(fetch, SUBMIT)).toEqual([
            {
                transaction: base64(signedBy(wallet.signature, OTHER_TX)),
                terms_signature: base58(wallet.signature),
            },
        ]);
    });

    it('says the payment is being prepared while the server builds it', async () => {
        const { wallet } = setup({ overrides: { [FRESH]: never } });

        const dialog = await toReview();
        sign();

        expect(
            await within(dialog).findByRole('heading', { name: 'Preparing the payment' }),
        ).toBeTruthy();
        expect(dialog.getAttribute('data-mesub-step')).toBe('approve');
        expect(wallet.signMessage).toHaveBeenCalledTimes(1);
        expect(wallet.signTransaction).not.toHaveBeenCalled();
    });

    it('shows new terms when it names some, and has them signed before anything is paid', async () => {
        const { fetch, wallet } = setup({
            overrides: {
                [FRESH]: inTurn(
                    () => built(OTHER_TX, OTHER_TERMS),
                    () => built(THIRD_TX, OTHER_TERMS),
                ),
            },
        });

        const dialog = await toReview();
        sign();

        expect(
            await within(dialog).findByText(
                'The terms had expired. These are fresh: check them again.',
            ),
        ).toBeTruthy();
        expect(dialog.getAttribute('data-mesub-step')).toBe('review');
        // The signature held is over other terms: nothing is paid with it.
        expect(wallet.signTransaction).not.toHaveBeenCalled();
        expect(made(fetch)).not.toContain(SUBMIT);

        sign();
        await within(dialog).findByRole('heading', { name: 'You are subscribed' });

        expect(
            wallet.signMessage.mock.calls.map(([input]) =>
                new TextDecoder().decode(input!.message),
            ),
        ).toEqual([TERMS, OTHER_TERMS]);
        expect(transactionsSigned(wallet)).toEqual([THIRD_TX]);
        // The same subscription throughout.
        expect(bodies(fetch, 'POST /subscriptions')).toHaveLength(1);
        expect(bodies(fetch, SUBMIT)).toHaveLength(1);
    });

    it.each([
        ['404', () => refusal(404, 'not_found', 'Nothing here.')],
        ['404 that is no JSON', () => new Response('Not Found', { status: 404 })],
        ['405', () => refusal(405, 'method_not_allowed', 'GET or POST.')],
    ])('signs the transaction it holds when an older server answers %s', async (_, answer) => {
        const { fetch, wallet } = setup({ overrides: { [FRESH]: answer } });

        const dialog = await toReview();
        sign();
        await within(dialog).findByRole('heading', { name: 'You are subscribed' });

        expect(within(dialog).queryByRole('alert')).toBeNull();
        expect(transactionsSigned(wallet)).toEqual([TX_BYTES]);
        expect(wallet.signMessage).toHaveBeenCalledTimes(1);
        expect(bodies(fetch, 'POST /subscriptions')).toHaveLength(1);
        expect(bodies(fetch, SUBMIT)).toHaveLength(1);
    });

    it("shows Mesub's refusal to build one, and asks the wallet for nothing more", async () => {
        const { fetch, wallet } = setup({
            overrides: {
                [FRESH]: () =>
                    refusal(409, 'plan_sunset', 'This plan no longer takes subscribers.'),
            },
        });

        const dialog = await toReview();
        sign();

        expect(
            await within(dialog).findByRole('heading', { name: 'Cannot subscribe' }),
        ).toBeTruthy();
        expect(within(dialog).getByRole('alert').textContent).toBe(
            'This plan no longer takes subscribers.',
        );
        expect(within(dialog).getByText('Nothing was charged.')).toBeTruthy();
        expect(wallet.signTransaction).not.toHaveBeenCalled();
        expect(made(fetch)).not.toContain(SUBMIT);
    });

    it('offers another checkout when the subscription is gone, never the transaction it holds', async () => {
        const { fetch, wallet } = setup({
            overrides: {
                [FRESH]: () => refusal(404, 'subscription_not_found', 'No such subscription.'),
            },
        });

        const dialog = await toReview();
        sign();

        expect(
            await within(dialog).findByRole('heading', { name: 'Could not subscribe' }),
        ).toBeTruthy();
        expect(within(dialog).getByRole('alert').textContent).toBe('No such subscription.');
        expect(within(dialog).getByRole('button', { name: 'Try again' })).toBeTruthy();
        expect(wallet.signTransaction).not.toHaveBeenCalled();
        expect(made(fetch)).not.toContain(SUBMIT);
    });

    it('says to sign in when the session ended meanwhile', async () => {
        const { wallet } = setup({
            overrides: { [FRESH]: () => refusal(401, 'unauthenticated', 'Sign in first.') },
        });

        const dialog = await toReview();
        sign();

        expect(await within(dialog).findByRole('heading', { name: 'Sign in first' })).toBeTruthy();
        expect(wallet.signTransaction).not.toHaveBeenCalled();
    });

    it('replaces a transaction that expired at submit, and keeps the terms signed', async () => {
        const { fetch, wallet, onSubscribed } = setup({
            overrides: {
                [FRESH]: inTurn(
                    () => built(OTHER_TX),
                    () => built(THIRD_TX),
                ),
                [SUBMIT]: inTurn(expiredAtSubmit, () =>
                    json(201, { subscription: subscription() }),
                ),
            },
        });
        // The second approval waits, so that what the dialog says then can be read.
        let approve!: () => void;
        wallet.signTransaction
            .mockImplementationOnce(async () => [
                { signedTransaction: signedBy(wallet.signature, OTHER_TX) },
            ])
            .mockImplementationOnce(
                () =>
                    new Promise((resolve) => {
                        approve = () =>
                            resolve([{ signedTransaction: signedBy(wallet.signature, THIRD_TX) }]);
                    }),
            );

        const dialog = await toReview();
        sign();

        // Back at the signing step, saying why, and that nothing moved.
        expect(await within(dialog).findByText(EXPIRED)).toBeTruthy();
        expect(
            within(dialog).getByRole('heading', { name: 'Approve the payment in Fake Wallet' }),
        ).toBeTruthy();
        expect(dialog.getAttribute('data-mesub-step')).toBe('approve');
        expect(within(dialog).queryByRole('alert')).toBeNull();

        await act(async () => approve());
        await within(dialog).findByRole('heading', { name: 'You are subscribed' });

        // The terms once, the transaction twice: the second one is the new one.
        expect(wallet.signMessage).toHaveBeenCalledTimes(1);
        expect(transactionsSigned(wallet)).toEqual([OTHER_TX, THIRD_TX]);
        expect(bodies(fetch, SUBMIT)).toEqual([
            {
                transaction: base64(signedBy(wallet.signature, OTHER_TX)),
                terms_signature: base58(wallet.signature),
            },
            {
                transaction: base64(signedBy(wallet.signature, THIRD_TX)),
                terms_signature: base58(wallet.signature),
            },
        ]);
        // Never a new subscription for it.
        expect(bodies(fetch, 'POST /subscriptions')).toHaveLength(1);
        expect(bodies(fetch, FRESH)).toHaveLength(2);
        expect(onSubscribed).toHaveBeenCalledTimes(1);
    });

    it('has the terms signed again too when the new transaction names others', async () => {
        const { fetch, wallet } = setup({
            overrides: {
                [FRESH]: inTurn(
                    () => built(OTHER_TX),
                    () => built(THIRD_TX, OTHER_TERMS),
                ),
                [SUBMIT]: inTurn(expiredAtSubmit, () =>
                    json(201, { subscription: subscription() }),
                ),
            },
        });

        const dialog = await toReview();
        sign();

        expect(
            await within(dialog).findByText(
                'The transaction expired before it was sent, and its terms with it. Nothing was charged: check these.',
            ),
        ).toBeTruthy();
        expect(dialog.getAttribute('data-mesub-step')).toBe('review');
        expect(wallet.signTransaction).toHaveBeenCalledTimes(1);

        sign();
        await within(dialog).findByRole('heading', { name: 'You are subscribed' });

        expect(
            wallet.signMessage.mock.calls.map(([input]) =>
                new TextDecoder().decode(input!.message),
            ),
        ).toEqual([TERMS, OTHER_TERMS]);
        expect(transactionsSigned(wallet)).toEqual([OTHER_TX, THIRD_TX]);
        expect(bodies(fetch, 'POST /subscriptions')).toHaveLength(1);
        expect(bodies(fetch, SUBMIT)).toHaveLength(2);
    });

    it('stops at the second expiry in a row, and says so', async () => {
        const { fetch, wallet, onSubscribed } = setup({ overrides: { [SUBMIT]: expiredAtSubmit } });

        const dialog = await toReview();
        sign();

        expect(
            await within(dialog).findByRole('heading', { name: 'Transaction expired' }),
        ).toBeTruthy();
        expect(within(dialog).getByRole('alert').textContent).toBe(
            'The transaction expired again before it could be sent. Try again in a moment.',
        );
        expect(within(dialog).getByText('Nothing was charged.')).toBeTruthy();
        // Two tries and no third: one transaction after the terms, one after the first expiry.
        expect(bodies(fetch, SUBMIT)).toHaveLength(2);
        expect(bodies(fetch, FRESH)).toHaveLength(2);
        expect(wallet.signTransaction).toHaveBeenCalledTimes(2);
        expect(wallet.signMessage).toHaveBeenCalledTimes(1);
        expect(bodies(fetch, 'POST /subscriptions')).toHaveLength(1);
        expect(onSubscribed).not.toHaveBeenCalled();

        // Asked for by hand, the count starts over: one expiry is replaced again.
        click('Try again');
        await within(dialog).findByRole('button', { name: 'Sign and pay 2 USDC' });
        sign();
        await within(dialog).findByRole('heading', { name: 'Transaction expired' });
        expect(bodies(fetch, SUBMIT)).toHaveLength(4);
    });

    it('stops at the first expiry on an older server, which builds none', async () => {
        const { fetch, wallet } = setup({
            overrides: {
                [FRESH]: () => refusal(404, 'not_found', 'Nothing here.'),
                [SUBMIT]: expiredAtSubmit,
            },
        });

        const dialog = await toReview();
        sign();

        expect(
            await within(dialog).findByRole('heading', { name: 'Transaction expired' }),
        ).toBeTruthy();
        expect(within(dialog).getByRole('alert').textContent).toBe(
            'The transaction expired before it could be sent.',
        );
        expect(within(dialog).getByText('Nothing was charged.')).toBeTruthy();
        expect(wallet.signTransaction).toHaveBeenCalledTimes(1);
        expect(bodies(fetch, SUBMIT)).toHaveLength(1);
        expect(bodies(fetch, 'POST /subscriptions')).toHaveLength(1);
    });

    /** Submit settled nothing, for that `reason_code`, in a sentence the widget never reads. */
    const unsettled =
        (code: string, status: 'pending' | 'failed' = 'pending') =>
        () =>
            json(201, {
                subscription: subscription({ status, access: false }),
                reason: 'Reworded any day.',
                reason_code: code,
            });

    it('replaces one that expired while its outcome was unknown, on Check again', async () => {
        const { fetch, wallet } = setup({
            overrides: {
                [FRESH]: inTurn(
                    () => built(OTHER_TX),
                    () => built(THIRD_TX),
                ),
                [SUBMIT]: inTurn(
                    () => refusal(502, 'unavailable', 'Mesub did not answer.'),
                    // Mesub co-signed it only then, too late; sent again, it answers from the chain.
                    expiredAtSubmit,
                    unsettled('transaction_expired'),
                    () => json(201, { subscription: subscription() }),
                ),
            },
        });

        const dialog = await toReview();
        sign();
        await within(dialog).findByRole('heading', { name: 'Still confirming' });

        click('Check again');
        await within(dialog).findByRole('heading', { name: 'You are subscribed' });

        expect(transactionsSigned(wallet)).toEqual([OTHER_TX, THIRD_TX]);
        expect(wallet.signMessage).toHaveBeenCalledTimes(1);
        expect(bodies(fetch, 'POST /subscriptions')).toHaveLength(1);
    });

    it('replaces a transaction whose reason_code says it expired: no failed payment', async () => {
        const { fetch, wallet, onSubscribed } = setup({
            overrides: {
                [FRESH]: inTurn(
                    () => built(OTHER_TX),
                    () => built(THIRD_TX),
                ),
                [SUBMIT]: inTurn(unsettled('transaction_expired'), () =>
                    json(201, { subscription: subscription() }),
                ),
            },
        });

        const dialog = await toReview();
        sign();
        await within(dialog).findByRole('heading', { name: 'You are subscribed' });

        expect(within(dialog).queryByText('Reworded any day.')).toBeNull();
        expect(wallet.signMessage).toHaveBeenCalledTimes(1);
        expect(transactionsSigned(wallet)).toEqual([OTHER_TX, THIRD_TX]);
        expect(bodies(fetch, SUBMIT)).toHaveLength(2);
        expect(bodies(fetch, 'POST /subscriptions')).toHaveLength(1);
        expect(onSubscribed).toHaveBeenCalledTimes(1);
    });

    it('checks the same transaction again when nothing landed yet, and replaces nothing', async () => {
        const { fetch, wallet } = setup({
            overrides: {
                [SUBMIT]: inTurn(unsettled('nothing_landed'), () =>
                    json(201, { subscription: subscription() }),
                ),
            },
        });

        const dialog = await toReview();
        sign();

        expect(
            await within(dialog).findByRole('heading', { name: 'Still confirming' }),
        ).toBeTruthy();
        expect(within(dialog).getByRole('alert').textContent).toBe(
            'The transaction has not landed yet. Wait a moment, then check again: nothing is paid twice.',
        );
        expect(within(dialog).getByText('Payment may be pending.')).toBeTruthy();

        click('Check again');
        await within(dialog).findByRole('heading', { name: 'You are subscribed' });

        const [first, second] = bodies(fetch, SUBMIT);
        expect(second).toEqual(first);
        expect(wallet.signTransaction).toHaveBeenCalledTimes(1);
        expect(bodies(fetch, FRESH)).toHaveLength(1);
    });

    it("shows Mesub's sentence for a code it does not know, and promises nothing on the money", async () => {
        setup({ overrides: { [SUBMIT]: unsettled('named_later', 'failed') } });

        const dialog = await toReview();
        sign();

        expect(
            await within(dialog).findByRole('heading', { name: 'Payment did not go through' }),
        ).toBeTruthy();
        expect(within(dialog).getByRole('alert').textContent).toBe('Reworded any day.');
        expect(within(dialog).queryByText('Nothing was charged.')).toBeNull();
    });

    it.each(['trial_unverified', 'named_later'])(
        'checks one still pending, never starts another: %s',
        async (code) => {
            const { wallet } = setup({ overrides: { [SUBMIT]: unsettled(code) } });

            const dialog = await toReview();
            sign();

            await within(dialog).findByRole('heading', { name: 'Still confirming' });
            expect(within(dialog).getByText('Payment may be pending.')).toBeTruthy();
            expect(within(dialog).queryByRole('button', { name: /Try again|another/ })).toBeNull();
            fireEvent.click(within(dialog).getByRole('button', { name: 'Check again' }));
            await within(dialog).findByRole('heading', { name: 'Still confirming' });
            expect(wallet.signTransaction).toHaveBeenCalledTimes(1);
        },
    );

    it('says nothing was charged when it failed on chain', async () => {
        setup({ overrides: { [SUBMIT]: unsettled('transaction_failed') } });

        const dialog = await toReview();
        sign();

        await within(dialog).findByRole('heading', { name: 'Payment did not go through' });
        expect(within(dialog).getByText('Nothing was charged.')).toBeTruthy();
    });

    it.each(['earlier_subscription_running', 'subscription_remade', 'subscription_mismatch'])(
        'offers no other try on a payment that did land: %s',
        async (code) => {
            setup({ overrides: { [SUBMIT]: unsettled(code) } });

            const dialog = await toReview();
            sign();

            await within(dialog).findByRole('heading', {
                name: 'Something went wrong after the payment',
            });
            expect(within(dialog).getByRole('alert').textContent).toBe(
                'Reworded any day. Contact Fraise before you pay again.',
            );
            expect(within(dialog).queryByText('Nothing was charged.')).toBeNull();
            expect(
                within(dialog).queryByRole('button', { name: /Try again|wallet|Back/ }),
            ).toBeNull();
        },
    );
});

describe('transaction_expires_at: a transaction replaced before it dies', () => {
    const SUBMIT = 'POST /subscriptions/sub_1/submit';
    const OTHER_TX = Uint8Array.from([9, 9, 9]);
    const THIRD_TX = Uint8Array.from([8, 8, 8]);

    /** That transaction, dying `ms` from now on the server's clock, with the server's `Date` if given. */
    const dyingIn = (transaction: Uint8Array, ms: number, serverDate?: number) => () => {
        const now = serverDate ?? Date.now();
        return json(
            201,
            {
                ...prepared(),
                transaction: base64(transaction),
                transaction_expires_at: new Date(now + ms).toISOString(),
            },
            serverDate === undefined ? {} : { Date: new Date(serverDate).toUTCString() },
        );
    };

    /** Each call answers with the next, the last one from then on. */
    function inTurn(...answers: (() => Response)[]): Handler {
        let call = 0;
        return () => answers[Math.min(call++, answers.length - 1)]!();
    }

    afterEach(() => {
        vi.useRealTimers();
    });

    const transactionsSigned = (wallet: ReturnType<typeof registerWallet>) =>
        wallet.signTransaction.mock.calls.map(([input]) => input!.transaction);

    /** The wallet takes `ms` to approve its first transaction. */
    function slowFirst(wallet: ReturnType<typeof registerWallet>, ms: number) {
        wallet.signTransaction.mockImplementationOnce(async (input) => {
            vi.setSystemTime(Date.now() + ms);
            return [{ signedTransaction: signedBy(wallet.signature, input!.transaction) }];
        });
    }

    it('never submits one the wallet held past its life: a fresh one is signed instead', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        const { fetch, wallet, onSubscribed } = setup({
            overrides: {
                [FRESH]: inTurn(dyingIn(OTHER_TX, 6_000), dyingIn(THIRD_TX, 30_000)),
            },
        });
        // Two seconds in the wallet: under the margin of what a submit takes.
        slowFirst(wallet, 2_000);

        const dialog = await toReview();
        sign();
        await within(dialog).findByRole('heading', { name: 'You are subscribed' });

        expect(transactionsSigned(wallet)).toEqual([OTHER_TX, THIRD_TX]);
        // Only the live one reached Mesub, with the terms signed once.
        expect(bodies(fetch, SUBMIT)).toEqual([
            {
                transaction: base64(signedBy(wallet.signature, THIRD_TX)),
                terms_signature: base58(wallet.signature),
            },
        ]);
        expect(wallet.signMessage).toHaveBeenCalledTimes(1);
        expect(bodies(fetch, 'POST /subscriptions')).toHaveLength(1);
        expect(onSubscribed).toHaveBeenCalledTimes(1);
    });

    it('submits one signed in time', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        const { fetch, wallet } = setup({
            overrides: { [FRESH]: dyingIn(OTHER_TX, 30_000) },
        });
        slowFirst(wallet, 10_000);

        const dialog = await toReview();
        sign();
        await within(dialog).findByRole('heading', { name: 'You are subscribed' });

        expect(transactionsSigned(wallet)).toEqual([OTHER_TX]);
        expect(bodies(fetch, FRESH)).toHaveLength(1);
        expect(bodies(fetch, SUBMIT)).toHaveLength(1);
    });

    it("counts the time left on the server's clock, not on a visitor's that is a minute ahead", async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        // The server's clock a minute behind this one: by this one, the transaction died already.
        const behind = () => Date.now() - 60_000;
        const { fetch, wallet } = setup({
            overrides: {
                [FRESH]: inTurn(
                    () => dyingIn(OTHER_TX, 30_000, behind())(),
                    () => dyingIn(THIRD_TX, 30_000, behind())(),
                ),
            },
        });
        // 26 seconds of its 30: past the margin, by the server's clock.
        slowFirst(wallet, 26_000);

        const dialog = await toReview();
        sign();
        await within(dialog).findByRole('heading', { name: 'You are subscribed' });

        expect(transactionsSigned(wallet)).toEqual([OTHER_TX, THIRD_TX]);
        expect(bodies(fetch, SUBMIT)).toHaveLength(1);
    });

    it('trusts the chain, not a clock that calls a transaction dead on arrival', async () => {
        const { fetch, wallet } = setup({
            overrides: { [FRESH]: dyingIn(OTHER_TX, -10_000) },
        });

        const dialog = await toReview();
        sign();
        await within(dialog).findByRole('heading', { name: 'You are subscribed' });

        expect(transactionsSigned(wallet)).toEqual([OTHER_TX]);
        expect(bodies(fetch, FRESH)).toHaveLength(1);
        expect(bodies(fetch, SUBMIT)).toHaveLength(1);
    });
});

describe('useSubscribe, for a button of your own', () => {
    function Own() {
        const { state, subscription: held, subscribe } = useSubscribe('pro');
        const [answer, setAnswer] = useState<string>('none');
        return (
            <>
                <button
                    type="button"
                    onClick={() =>
                        void subscribe().then((result) => setAnswer(result ? result.id : 'null'))
                    }
                >
                    Buy
                </button>
                <output>
                    {state}:{held?.id ?? '-'}:{answer}
                </output>
            </>
        );
    }

    function own(overrides: Record<string, Handler> = {}) {
        const fetch = server(checkout({ ...routes, ...overrides }));
        const wallet = registerWallet();
        render(
            <MesubProvider endpoint={ENDPOINT} fetch={fetch}>
                <Own />
            </MesubProvider>,
        );
        return { fetch, wallet };
    }

    it('resolves with the subscription once the dialog is closed', async () => {
        own();

        click('Buy');
        const dialog = await screen.findByRole('dialog');
        fireEvent.click(
            await within(dialog).findByRole('button', { name: 'Continue with a wallet' }),
        );
        fireEvent.click(await within(dialog).findByRole('button', { name: 'Fake Wallet' }));
        fireEvent.click(await within(dialog).findByRole('button', { name: 'Sign and pay 2 USDC' }));
        await within(dialog).findByRole('heading', { name: 'You are subscribed' });
        expect(screen.getByRole('status').textContent).toBe('subscribed:sub_1:none');

        fireEvent.click(within(dialog).getByRole('button', { name: 'Done' }));
        await waitFor(() =>
            expect(screen.getByRole('status').textContent).toBe('subscribed:sub_1:sub_1'),
        );
    });

    it('resolves with null when the dialog is closed before the end', async () => {
        own();

        click('Buy');
        const dialog = await screen.findByRole('dialog');
        await within(dialog).findByRole('button', { name: 'Continue with a wallet' });
        expect(screen.getByRole('status').textContent).toBe('open:-:none');
        fireEvent.keyDown(dialog, { key: 'Escape' });

        await waitFor(() => expect(screen.getByRole('status').textContent).toBe('idle:-:null'));
    });

    it('throws outside the provider', () => {
        const silenced = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        expect(() => render(<Own />)).toThrow('@mesub/react must be used inside <MesubProvider>');
        silenced.mockRestore();
    });
});

describe('the button', () => {
    it('takes a label, button props and a ref, and an onClick that can stop it', async () => {
        const fetch = server(checkout(routes));
        const ref = { current: null as HTMLButtonElement | null };
        render(
            <MesubProvider endpoint={ENDPOINT} fetch={fetch} theme="dark">
                <SubscribeButton
                    plan="pro"
                    ref={ref}
                    className="mine"
                    onClick={(event) => event.preventDefault()}
                >
                    Go Pro
                </SubscribeButton>
            </MesubProvider>,
        );

        const own = screen.getByRole('button', { name: 'Go Pro' });
        expect(ref.current).toBe(own);
        expect(own.className).toBe('mine');
        expect(own.getAttribute('type')).toBe('button');
        expect(own.getAttribute('data-mesub-theme')).toBe('dark');

        fireEvent.click(own);
        expect(screen.queryByRole('dialog')).toBeNull();
        expect(fetch).not.toHaveBeenCalled();
    });

    it('puts the theme on the dialog', async () => {
        render(
            <MesubProvider endpoint={ENDPOINT} fetch={server(checkout(routes))} theme="dark">
                <SubscribeButton plan="pro" />
            </MesubProvider>,
        );

        fireEvent.click(button());
        expect((await screen.findByRole('dialog')).getAttribute('data-mesub-theme')).toBe('dark');
    });
});
