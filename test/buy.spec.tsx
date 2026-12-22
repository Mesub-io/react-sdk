import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import {
    BuyButton,
    ManageButton,
    ManageSubscriptions,
    MesubProvider,
    MesubPurchases,
    type BuyTarget,
    type MesubOffer,
    type MesubPurchase,
} from '../src';
import { offerPrice, offerTerm } from '../src/buy-button';
import { purchaseAccess } from '../src/purchases';
import {
    bodies,
    ENDPOINT,
    json,
    made,
    never,
    plan,
    refusal,
    server,
    subscription,
    type Handler,
} from './helpers';

const DAY = 86_400_000;
// A token off the vouched list, as an offer's `mint` names it.
const BONK = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

// An offer priced in that token, as @mesub/node's widget route serves it: no symbol, no token.
const offList: MesubOffer = {
    id: 'offer_1',
    name: 'Pro for life',
    description: null,
    project_name: 'Northwind',
    logo_url: null,
    amount: '1000000000',
    amount_display: '1000',
    decimals: 6,
    symbol: null,
    mint: BONK,
    token: null,
    amount_usd: null,
    access_kind: 'lifetime',
    access_days: null,
    available: true,
};

const lifetime: MesubOffer = {
    id: 'offer_1',
    name: 'Pro for life',
    description: null,
    project_name: 'Northwind',
    logo_url: null,
    amount: '199000000',
    amount_display: '199',
    decimals: 6,
    symbol: 'USDC',
    access_kind: 'lifetime',
    access_days: null,
    available: true,
};

const pass: MesubOffer = {
    ...lifetime,
    id: 'offer_2',
    name: 'Pro, 30 days',
    amount: '25000000',
    amount_display: '25',
    access_kind: 'pass',
    access_days: 30,
};

function purchase(overrides: Partial<MesubPurchase> = {}): MesubPurchase {
    return {
        id: 'pur_1',
        offer: { id: 'offer_1', name: 'Pro for life' },
        project_name: 'Northwind',
        logo_url: null,
        amount: '199000000',
        amount_display: '199',
        decimals: 6,
        symbol: 'USDC',
        access_kind: 'lifetime',
        access_until: null,
        paid_at: '2026-12-01T10:00:00.000Z',
        tx_id: '5xTx',
        ...overrides,
    };
}

const URL_OUT = 'https://mesub.io/pay/tok_1';

function buy(
    handlers: Record<string, Handler>,
    onCheckout?: (url: string) => void,
    target?: BuyTarget,
) {
    const fetch = server({ 'GET /offers/offer_1': () => json(200, lifetime), ...handlers });
    render(
        <MesubProvider endpoint={ENDPOINT} fetch={fetch}>
            <BuyButton offer="offer_1" onCheckout={onCheckout} target={target} />
        </MesubProvider>,
    );
    return fetch;
}

// A tab window.open hands back, or null for a blocked one.
function opens(tab: { location: { href: string }; opener: unknown; closed: boolean } | null) {
    const close = vi.fn(() => {
        if (tab) tab.closed = true;
    });
    const open = vi.fn(() => (tab ? Object.assign(tab, { close }) : null));
    vi.stubGlobal('open', open);
    return { open, close };
}

function blankTab() {
    return { location: { href: 'about:blank' }, opener: window as unknown, closed: false };
}

// window.location.assign, watched, for the duration of `run`.
async function assigning(run: (assign: ReturnType<typeof vi.fn>) => Promise<void>) {
    const assign = vi.fn();
    const location = window.location;
    Object.defineProperty(window, 'location', {
        configurable: true,
        value: { ...location, assign },
    });
    try {
        await run(assign);
    } finally {
        Object.defineProperty(window, 'location', { configurable: true, value: location });
    }
}

describe('BuyButton', () => {
    // No test opens a real tab; each may hand back its own.
    beforeEach(() => opens(null));
    afterEach(() => vi.unstubAllGlobals());

    it('shows the price and the access once the offer is read', async () => {
        buy({});

        expect(
            ((await screen.findByRole('button', { name: 'Buy for 199 USDC' })) as HTMLButtonElement)
                .disabled,
        ).toBe(false);
        expect(screen.getByText('Lifetime access')).toBeTruthy();
    });

    it('names a token off the list by its short mint, never a bare amount (#118)', async () => {
        buy({ 'GET /offers/offer_1': () => json(200, offList) });

        expect(await screen.findByRole('button', { name: 'Buy for 1,000 DezX…B263' })).toBeTruthy();
    });

    it('says Buy while the offer is unread, and stays usable', () => {
        buy({ 'GET /offers/offer_1': never });

        expect((screen.getByRole('button', { name: 'Buy' }) as HTMLButtonElement).disabled).toBe(
            false,
        );
    });

    it('asks the server for a link and hands it over', async () => {
        const onCheckout = vi.fn();
        const fetch = buy(
            { 'POST /offers/offer_1/checkout': () => json(201, { url: URL_OUT }) },
            onCheckout,
        );

        fireEvent.click(await screen.findByRole('button', { name: 'Buy for 199 USDC' }));

        await waitFor(() => expect(onCheckout).toHaveBeenCalledWith(URL_OUT));
        expect(bodies(fetch, 'POST /offers/offer_1/checkout')).toEqual([{}]);
        expect(
            (screen.getByRole('button', { name: 'Buy for 199 USDC' }) as HTMLButtonElement)
                .disabled,
        ).toBe(false);
    });

    it('opens the checkout in a new tab, cut from this page, and stays usable', async () => {
        const tab = blankTab();
        const { open, close } = opens(tab);
        await assigning(async (assign) => {
            buy({ 'POST /offers/offer_1/checkout': () => json(201, { url: URL_OUT }) });

            fireEvent.click(await screen.findByRole('button', { name: 'Buy for 199 USDC' }));

            expect(open).toHaveBeenCalledWith('', '_blank');
            expect(tab.opener).toBeNull();
            await waitFor(() => expect(tab.location.href).toBe(URL_OUT));
            expect(assign).not.toHaveBeenCalled();
            expect(close).not.toHaveBeenCalled();
            expect(
                (
                    (await screen.findByRole('button', {
                        name: 'Buy for 199 USDC',
                    })) as HTMLButtonElement
                ).getAttribute('aria-busy'),
            ).toBeNull();
        });
    });

    it('leaves for the checkout in this tab when the new one is blocked', async () => {
        opens(null);
        await assigning(async (assign) => {
            buy({ 'POST /offers/offer_1/checkout': () => json(201, { url: URL_OUT }) });

            fireEvent.click(await screen.findByRole('button', { name: 'Buy for 199 USDC' }));

            await waitFor(() => expect(assign).toHaveBeenCalledWith(URL_OUT));
            expect(
                screen.getByRole('button', { name: 'Opening checkout' }).getAttribute('aria-busy'),
            ).toBe('true');
        });
    });

    it('closes the new tab when no link comes, and says why', async () => {
        const tab = blankTab();
        const { open, close } = opens(tab);
        buy({
            'POST /offers/offer_1/checkout': () =>
                refusal(409, 'offer_stopped', 'This offer is stopped.'),
        });

        fireEvent.click(await screen.findByRole('button', { name: 'Buy for 199 USDC' }));

        expect((await screen.findByRole('alert')).textContent).toContain(
            'This offer is no longer sold.',
        );
        expect(open).toHaveBeenCalledTimes(1);
        expect(close).toHaveBeenCalledTimes(1);
        expect(tab.location.href).toBe('about:blank');
    });

    it('opens no tab with onCheckout', async () => {
        const { open } = opens(blankTab());
        const onCheckout = vi.fn();
        buy({ 'POST /offers/offer_1/checkout': () => json(201, { url: URL_OUT }) }, onCheckout);

        fireEvent.click(await screen.findByRole('button', { name: 'Buy for 199 USDC' }));

        await waitFor(() => expect(onCheckout).toHaveBeenCalledWith(URL_OUT));
        expect(open).not.toHaveBeenCalled();
    });

    it('leaves this page for the checkout with target="same-tab"', async () => {
        const { open } = opens(blankTab());
        await assigning(async (assign) => {
            buy(
                { 'POST /offers/offer_1/checkout': () => json(201, { url: URL_OUT }) },
                undefined,
                'same-tab',
            );

            fireEvent.click(await screen.findByRole('button', { name: 'Buy for 199 USDC' }));

            await waitFor(() => expect(assign).toHaveBeenCalledWith(URL_OUT));
            expect(open).not.toHaveBeenCalled();
            expect(
                screen.getByRole('button', { name: 'Opening checkout' }).getAttribute('aria-busy'),
            ).toBe('true');
        });
    });

    it('asks once while a link is being made', async () => {
        const fetch = buy({ 'POST /offers/offer_1/checkout': never });
        const button = await screen.findByRole('button', { name: 'Buy for 199 USDC' });

        fireEvent.click(button);
        fireEvent.click(await screen.findByRole('button', { name: 'Opening checkout' }));

        expect(made(fetch).filter((call) => call === 'POST /offers/offer_1/checkout')).toHaveLength(
            1,
        );
    });

    it('says to sign in on a 401', async () => {
        buy({
            'POST /offers/offer_1/checkout': () =>
                refusal(401, 'unauthenticated', 'Sign in first.'),
        });

        fireEvent.click(await screen.findByRole('button', { name: 'Buy for 199 USDC' }));

        expect((await screen.findByRole('alert')).textContent).toContain(
            'Sign in on this site to buy.',
        );
    });

    it.each([
        ['offer_already_paid', 'You already have lifetime access. There is nothing to buy.'],
        ['lifetime_already_held', 'You already have lifetime access. There is nothing to buy.'],
        ['offer_archived', 'This offer is no longer sold.'],
        ['offer_stopped', 'This offer is no longer sold.'],
        ['purchase_cap_reached', 'This offer cannot be bought right now.'],
    ])("says %s in the buyer's words, not the API's", async (code, words) => {
        buy({
            'POST /offers/offer_1/checkout': () =>
                refusal(409, code, 'This customer holds lifetime access to what this pass grants.'),
        });

        fireEvent.click(await screen.findByRole('button', { name: 'Buy for 199 USDC' }));

        const alert = await screen.findByRole('alert');
        expect(alert.textContent).toContain(words);
        expect(alert.textContent).not.toContain('This customer');
    });

    it("says the merchant server's own refusal", async () => {
        buy({
            'POST /offers/offer_1/checkout': () =>
                refusal(403, 'not_allowed', 'Only members can buy this.'),
        });

        fireEvent.click(await screen.findByRole('button', { name: 'Buy for 199 USDC' }));

        expect((await screen.findByRole('alert')).textContent).toContain(
            'Only members can buy this.',
        );
    });

    it('refuses an answer that is no link', async () => {
        buy({ 'POST /offers/offer_1/checkout': () => json(201, { url: 'javascript:alert(1)' }) });

        fireEvent.click(await screen.findByRole('button', { name: 'Buy for 199 USDC' }));

        expect((await screen.findByRole('alert')).textContent).toContain(
            'The server answered no checkout link.',
        );
    });

    it('says an offer cannot be bought, stopped or past its cap, and offers nothing to click', async () => {
        buy({ 'GET /offers/offer_1': () => json(200, { ...lifetime, available: false }) });

        expect(
            ((await screen.findByRole('button', { name: 'Not available' })) as HTMLButtonElement)
                .disabled,
        ).toBe(true);
    });

    it('says an unknown offer is not sold', async () => {
        buy({
            'POST /offers/offer_1/checkout': () =>
                refusal(404, 'offer_not_found', 'No such offer.'),
        });

        fireEvent.click(await screen.findByRole('button', { name: 'Buy for 199 USDC' }));

        expect((await screen.findByRole('alert')).textContent).toContain('This offer is not sold.');
    });
});

describe('another customer signed in since the click', () => {
    afterEach(() => vi.unstubAllGlobals());

    /** The first customer's click, still unanswered as the second one signs in. */
    async function clicked(mode: 'key' | 'fetch', onCheckout?: (url: string) => void) {
        let answer!: (response: Response) => void;
        const tab = { closed: false, close: vi.fn(), location: { href: 'about:blank' } };
        vi.stubGlobal('open', () => tab);
        const routes = server({
            'GET /offers/offer_1': () => json(200, lifetime),
            'POST /offers/offer_1/checkout': () =>
                new Promise<Response>((resolve) => (answer = resolve)),
        });
        const session = () => (url: string, init: RequestInit) => routes(url, init);
        const first = session();
        let signIn!: () => void;
        function Site() {
            const [at, setAt] = useState({ customer: 'A', fetch: first });
            signIn = () => act(() => setAt({ customer: 'B', fetch: session() }));
            return (
                <MesubProvider
                    key={mode === 'key' ? at.customer : 'site'}
                    endpoint={ENDPOINT}
                    fetch={at.fetch}
                >
                    <BuyButton offer="offer_1" onCheckout={onCheckout} />
                </MesubProvider>
            );
        }
        render(<Site />);
        fireEvent.click(await screen.findByRole('button', { name: 'Buy for 199 USDC' }));
        return { tab, signIn, answers: (response: Response) => act(async () => answer(response)) };
    }

    const link = (whose: string) => json(201, { url: `https://mesub.io/c/${whose}` });

    it('opens nobody the link of the first, once the provider is keyed', async () => {
        const { tab, signIn, answers } = await clicked('key');
        signIn();
        await answers(link('first'));

        expect(tab.location.href).toBe('about:blank');
        expect(tab.close).toHaveBeenCalled();
        expect(await screen.findByRole('button', { name: 'Buy for 199 USDC' })).toBeTruthy();
    });

    it('hands no link of the first over, once the provider is keyed', async () => {
        const onCheckout = vi.fn();
        const { signIn, answers } = await clicked('key', onCheckout);
        signIn();
        await answers(link('first'));

        expect(onCheckout).not.toHaveBeenCalled();
    });

    it.each([
        ['link', () => link('first')],
        ['refusal', () => refusal(409, 'lifetime_already_held', 'Held.')],
    ])('asks again with a new fetch, the first one got a %s', async (_, first) => {
        const { tab, signIn, answers } = await clicked('fetch');
        signIn();
        await answers(first());
        expect(tab.location.href).toBe('about:blank');
        await answers(link('second'));

        expect(tab.location.href).toBe('https://mesub.io/c/second');
        expect(screen.queryByRole('alert')).toBeNull();
    });
});

describe('a fetch written in place, on a page that draws again', () => {
    afterEach(() => vi.unstubAllGlobals());

    /** Every click draws the page again, as a merchant's own `onClick` that sets a state does. */
    function draws(checkout: Handler) {
        const tab = { closed: false, close: vi.fn(), location: { href: 'about:blank' } };
        vi.stubGlobal('open', () => tab);
        const routes = server({
            'GET /offers/offer_1': () => json(200, lifetime),
            'POST /offers/offer_1/checkout': checkout,
        });
        let draw!: () => void;
        function Page() {
            const [, setDrawn] = useState(0);
            draw = () => setDrawn((now) => now + 1);
            return (
                <MesubProvider endpoint={ENDPOINT} fetch={(url, init) => routes(url, init)}>
                    <BuyButton offer="offer_1" onClick={draw} />
                </MesubProvider>
            );
        }
        render(<Page />);
        return { tab, draw: () => act(() => draw()) };
    }

    it('still opens the checkout', async () => {
        const { tab } = draws(() => json(201, { url: URL_OUT }));
        fireEvent.click(await screen.findByRole('button', { name: 'Buy for 199 USDC' }));

        await waitFor(() => expect(tab.location.href).toBe(URL_OUT));
        expect(tab.close).not.toHaveBeenCalled();
    });

    it('keeps a refusal on screen', async () => {
        const { draw } = draws(() => refusal(409, 'lifetime_already_held', 'Held.'));
        fireEvent.click(await screen.findByRole('button', { name: 'Buy for 199 USDC' }));
        await screen.findByRole('alert');
        draw();

        expect(screen.getByRole('alert').textContent).toContain('You already have lifetime access');
    });
});

describe('offer words', () => {
    it('prices with the symbol, grouped', () => {
        expect(offerPrice({ amount_display: '1999', symbol: 'USDC' })).toBe('1,999 USDC');
        expect(
            offerPrice({
                amount_display: '1999',
                symbol: 'USDC',
                mint: USDC_MINT,
                token: { symbol: 'USDC', name: null, logo_url: null, verified: true },
            }),
        ).toBe('1,999 USDC');
        expect(offerPrice({ amount_display: '0.5', symbol: 'SOL', mint: null })).toBe('0.5 SOL');
    });

    it('prices a token off the list with its short mint, as the checkout names it', () => {
        expect(offerPrice(offList)).toBe('1,000 DezX…B263');
        expect(offerPrice({ amount_display: '1000', symbol: null, mint: BONK })).toBe(
            '1,000 DezX…B263',
        );
    });

    it('prices with the amount alone only from a server that serves no mint', () => {
        expect(offerPrice({ amount_display: '5', symbol: null })).toBe('5');
        expect(offerPrice({ amount_display: '5', symbol: null, mint: null })).toBe('5');
    });

    it('says the access', () => {
        expect(offerTerm(lifetime)).toBe('Lifetime access');
        expect(offerTerm(pass)).toBe('30 days of access');
        expect(offerTerm({ access_kind: 'pass', access_days: 1 })).toBe('1 day of access');
    });

    it('says how long a purchase gives access', () => {
        const now = Date.parse('2026-12-10T00:00:00.000Z');
        expect(purchaseAccess(purchase(), now)).toEqual({ term: 'Lifetime', live: true });

        const running = purchase({
            access_kind: 'pass',
            access_until: new Date(now + 5 * DAY).toISOString(),
        });
        expect(purchaseAccess(running, now)).toMatchObject({ live: true });
        expect(purchaseAccess(running, now).term).toMatch(/^Until .*, 5 days left$/);
        const last = purchase({
            access_kind: 'pass',
            access_until: new Date(now + 3_600_000).toISOString(),
        });
        expect(purchaseAccess(last, now).term).toMatch(/, 1 day left$/);

        const over = purchase({
            access_kind: 'pass',
            access_until: new Date(now - DAY).toISOString(),
        });
        expect(purchaseAccess(over, now)).toMatchObject({ live: false });
        expect(purchaseAccess(over, now).term).toMatch(/^Ended /);
    });
});

describe('purchases', () => {
    const list =
        (purchases: MesubPurchase[], has_more = false) =>
        () =>
            json(200, { purchases, has_more });

    it('lists what the customer bought, with the transaction', async () => {
        const fetch = server({ 'GET /purchases': list([purchase()]) });
        render(
            <MesubProvider endpoint={ENDPOINT} fetch={fetch}>
                <MesubPurchases />
            </MesubProvider>,
        );

        const listed = await screen.findByRole('list', { name: 'Your purchases' });
        const row = within(listed).getByRole('listitem');
        expect(row.textContent).toContain('Pro for life');
        expect(row.textContent).toContain('by Northwind');
        expect(row.textContent).toContain('Lifetime');
        expect(within(row).getByRole('link', { name: '199 USDC' }).getAttribute('href')).toContain(
            '5xTx',
        );
    });

    it('names a token off the list by its short mint (#118)', async () => {
        const fetch = server({
            'GET /purchases': list([
                purchase({ amount_display: '1000', symbol: null, mint: BONK }),
            ]),
        });
        render(
            <MesubProvider endpoint={ENDPOINT} fetch={fetch}>
                <MesubPurchases />
            </MesubProvider>,
        );

        const listed = await screen.findByRole('list', { name: 'Your purchases' });
        expect(within(listed).getByRole('link', { name: '1,000 DezX…B263' })).toBeTruthy();
    });

    it('says none, signed out, and a list cut short', async () => {
        const empty = server({ 'GET /purchases': list([]) });
        const { unmount } = render(
            <MesubProvider endpoint={ENDPOINT} fetch={empty}>
                <MesubPurchases />
            </MesubProvider>,
        );
        expect(await screen.findByText('You have bought nothing yet.')).toBeTruthy();
        unmount();

        const out = server({
            'GET /purchases': () => refusal(401, 'unauthenticated', 'Sign in first.'),
        });
        const second = render(
            <MesubProvider endpoint={ENDPOINT} fetch={out}>
                <MesubPurchases />
            </MesubProvider>,
        );
        expect(await screen.findByText('Sign in on this site to see your purchases.')).toBeTruthy();
        second.unmount();

        const more = server({ 'GET /purchases': list([purchase()], true) });
        render(
            <MesubProvider endpoint={ENDPOINT} fetch={more}>
                <MesubPurchases />
            </MesubProvider>,
        );
        expect(
            await screen.findByText('Only your most recent purchases are listed here.'),
        ).toBeTruthy();
    });

    it('shows nothing on a server without the route', async () => {
        const fetch = server({
            'GET /purchases': () => refusal(404, 'not_found', 'Nothing here.'),
        });
        const { container } = render(
            <MesubProvider endpoint={ENDPOINT} fetch={fetch}>
                <MesubPurchases />
            </MesubProvider>,
        );

        await waitFor(() => expect(made(fetch)).toContain('GET /purchases'));
        await waitFor(() => expect(container.innerHTML).toBe(''));
    });

    it('reads again on Try again', async () => {
        let fail = true;
        const fetch = server({
            'GET /purchases': () =>
                fail ? refusal(500, 'unexpected', 'Down.') : list([purchase()])(),
        });
        render(
            <MesubProvider endpoint={ENDPOINT} fetch={fetch}>
                <MesubPurchases />
            </MesubProvider>,
        );

        expect((await screen.findByRole('alert')).textContent).toContain('Down.');
        fail = false;
        fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
        expect(await screen.findByRole('list', { name: 'Your purchases' })).toBeTruthy();
    });

    it('stays out of ManageSubscriptions unless the provider asks', async () => {
        const fetch = server({ 'GET /subscriptions': () => json(200, { subscriptions: [] }) });
        render(
            <MesubProvider endpoint={ENDPOINT} fetch={fetch}>
                <ManageSubscriptions />
            </MesubProvider>,
        );

        await screen.findByText('You have no subscription yet.');
        expect(made(fetch)).not.toContain('GET /purchases');
    });

    it('follows the subscriptions in ManageSubscriptions with purchases on', async () => {
        const fetch = server({
            'GET /subscriptions': () => json(200, { subscriptions: [subscription()] }),
            'GET /plans/pro': () => json(200, plan),
            'GET /purchases': list([purchase()]),
        });
        render(
            <MesubProvider endpoint={ENDPOINT} fetch={fetch} purchases>
                <ManageSubscriptions />
            </MesubProvider>,
        );

        await screen.findByRole('list', { name: 'Your subscriptions' });
        expect((await screen.findByRole('list', { name: 'Your purchases' })).textContent).toContain(
            'Pro for life',
        );
    });

    it('folds them into the subscription window', async () => {
        const fetch = server({
            'GET /subscriptions': () => json(200, { subscriptions: [subscription()] }),
            'GET /subscriptions/sub_1': () =>
                json(200, { subscription: subscription(), upcoming: [], payments: [] }),
            'GET /plans/pro': () => json(200, plan),
            'GET /purchases': list([
                purchase(),
                purchase({
                    id: 'pur_2',
                    offer: { id: 'offer_2', name: 'Pro, 30 days' },
                    amount_display: '25',
                    access_kind: 'pass',
                    access_until: '2999-01-01T00:00:00.000Z',
                }),
            ]),
        });
        render(
            <MesubProvider endpoint={ENDPOINT} fetch={fetch} purchases>
                <ManageButton plan="pro" />
            </MesubProvider>,
        );

        fireEvent.click(screen.getByRole('button', { name: 'Manage subscription' }));

        const section = await screen.findByRole('region', { name: 'Purchases' });
        expect(section.textContent).toContain('Pro for life');
        expect(section.textContent).toContain('Pro, 30 days');
        expect(section.textContent).toContain('25 USDC');
    });
});
