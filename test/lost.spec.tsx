import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { StrictMode, useEffect, useState } from 'react';
import { ManageSubscriptions, MesubProvider, SubscribeButton } from '../src';
import { forgetSends } from '../src/sends';
import {
    bodies,
    checkout,
    ENDPOINT,
    json,
    made,
    never,
    OTHER_WALLET,
    plan,
    prepared,
    refusal,
    server,
    subscription,
    TX_BASE64,
    type Handler,
} from './helpers';
import { registerWallet } from './wallets';

/**
 * A payment that may have been taken is never said unpaid, nor paid a second
 * time: a submit left without an answer is checked, whatever comes next, until
 * Mesub says what became of it.
 */

const SUBMIT = 'POST /subscriptions/sub_1/submit';
const READ = 'GET /subscriptions/sub_1';
const html = (status: number) =>
    new Response('<h1>Sign in</h1>', { status, headers: { 'Content-Type': 'text/html' } });
const paid = () => json(201, { subscription: subscription() });
const down: Handler = () => html(504);

function mount(submit: Handler, overrides: Record<string, Handler> = {}, strict = false) {
    let answer = submit;
    const fetch = server(
        checkout({
            'GET /plans/pro': () => json(200, plan),
            'GET /plans/team': () => json(200, { ...plan, slug: 'team', name: 'Team' }),
            'POST /subscriptions': () => json(201, prepared()),
            [SUBMIT]: (body) => answer(body),
            ...overrides,
        }),
    );
    const onSubscribed = vi.fn();
    const first = registerWallet();
    const second = registerWallet({ name: 'Second Wallet', address: OTHER_WALLET });
    let show!: (next: { slug?: string; page?: boolean }) => void;
    function Site() {
        const [at, setAt] = useState<{ slug?: string; page?: boolean }>({});
        show = (next) => act(() => setAt(next));
        return at.page === false ? null : (
            <MesubProvider endpoint={ENDPOINT} fetch={fetch}>
                <SubscribeButton plan={at.slug ?? 'pro'} onSubscribed={onSubscribed} />
            </MesubProvider>
        );
    }
    const view = render(strict ? <StrictMode children={<Site />} /> : <Site />);
    return {
        fetch,
        onSubscribed,
        first,
        second,
        view,
        show: (next: { slug?: string; page?: boolean }) => show(next),
        answers: (next: Handler) => (answer = next),
        submits: () => bodies(fetch, SUBMIT),
    };
}

const said = () => screen.getByRole('dialog').textContent ?? '';
const press = async (name: string | RegExp) =>
    fireEvent.click(await screen.findByRole('button', { name }));
const heading = (name: string) => screen.findByRole('heading', { name });
const open = () => press('Subscribe');
const close = async () => {
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
};

async function pay() {
    await open();
    await press('Continue with a wallet');
    await press(/Fake Wallet/);
    await press('Sign and pay 2 USDC');
}

/** In doubt: nothing said unpaid, and no way to a new signature nor to another wallet. */
function inDoubt() {
    expect(said()).toContain('Payment may be pending.');
    expect(said()).not.toContain('Nothing was charged');
    const names = within(screen.getByRole('dialog'))
        .getAllByRole('button')
        .map((button) => button.textContent || button.getAttribute('aria-label'));
    expect(names).toEqual(['Close', 'Check again']);
}

/** Checked again: the same bytes, and the payment found. */
async function found(site: ReturnType<typeof mount>, builds = 1) {
    site.answers(paid);
    await press('Check again');
    await heading('You are subscribed');
    const sent = site.submits();
    expect(new Set(sent.map((body) => JSON.stringify(body))).size).toBe(1);
    expect(site.first.signTransaction).toHaveBeenCalledTimes(1);
    expect(site.second.signTransaction).not.toHaveBeenCalled();
    expect(bodies(site.fetch, 'POST /subscriptions')).toHaveLength(builds);
    await waitFor(() => expect(site.onSubscribed).toHaveBeenCalledTimes(1));
}

describe('a submit that got no answer, then one that says nothing of it', () => {
    it.each<[string, Handler]>([
        ['a 401, the session over', () => refusal(401, 'unauthenticated', 'Sign in first.')],
        ["a 403 of the site's own", () => refusal(403, 'forbidden', 'No.')],
        ['a 403 page', () => html(403)],
        ['a 404 page', () => html(404)],
        ['a 409 about something else', () => refusal(409, 'already_subscribed', 'Already.')],
        ['a 409 with no code', () => html(409)],
        // Said of this request: an earlier one may have been let through, and be landing.
        ['another tab had one built', () => refusal(400, 'not_our_transaction', 'Not ours.')],
        ['terms that changed', () => refusal(409, 'terms_changed', 'Changed.')],
        ['terms taken meanwhile', () => refusal(403, 'terms_used', 'Used.')],
        ['a plan full since', () => refusal(409, 'seat_cap_reached', 'Full.')],
        ['a period about to turn', () => refusal(409, 'comeback_period_rolling', 'Wait.')],
        ['a lifetime bought since', () => refusal(409, 'lifetime_access_held', 'Held.')],
        ['terms too old, heard once', () => refusal(403, 'terms_expired', 'Expired.')],
        ['a 429', () => refusal(429, 'rate_limited', 'Too many.', { 'Retry-After': '20' })],
        ['a 408', () => html(408)],
        ['a 500', () => refusal(500, 'unexpected', 'Oops.')],
        ['a 503', () => refusal(503, 'network_unavailable', 'Down.')],
        ['a sign-in page', () => html(200)],
        ['JSON that is not the routes', () => json(200, { login: true })],
        [
            'a reason with no code',
            () => json(201, { subscription: subscription({ status: 'pending' }), reason: 'Hm.' }),
        ],
        [
            'no network',
            () => {
                throw new TypeError('Failed to fetch');
            },
        ],
    ])('stays in doubt on %s', async (_, next) => {
        const site = mount(down);
        await pay();
        await heading('Still confirming');
        inDoubt();

        site.answers(next);
        await press('Check again');
        await waitFor(() => expect(site.submits()).toHaveLength(2));
        await heading('Still confirming');
        inDoubt();
        // Twice, and it still is.
        await press('Check again');
        await waitFor(() => expect(site.submits()).toHaveLength(3));
        await heading('Still confirming');
        inDoubt();

        await found(site);
    });

    it('says to sign in in another tab, and keeps the check', async () => {
        const site = mount(down);
        await pay();
        await heading('Still confirming');
        site.answers(() => refusal(401, 'unauthenticated', 'Sign in first.'));
        await press('Check again');

        await waitFor(() =>
            expect(said()).toContain(
                'You are not signed in on this site any more. Sign in in another tab, then check again.',
            ),
        );
        inDoubt();
    });

    it.each([
        [409, 'transaction_refused', 'The network refused it.'],
        [403, 'invalid_terms_signature', 'Not a signature of it.'],
        [403, 'terms_missing', 'Ask for the terms.'],
    ])('ends on Mesub saying it never left: %i %s', async (status, code, message) => {
        const site = mount(down);
        await pay();
        await heading('Still confirming');
        site.answers(() => refusal(status, code, message));
        await press('Check again');

        await heading('Could not subscribe');
        expect(said()).toContain('Nothing was charged.');
        expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
        // Over: opened again, it starts from the plan.
        await close();
        await open();
        expect(await screen.findByRole('button', { name: 'Continue with a wallet' })).toBeTruthy();
    });
});

describe('a refusal that says it with time', () => {
    const expired: Handler = () => refusal(403, 'terms_expired', 'These terms expired.');

    it('believes terms too old once a minute went by', async () => {
        const site = mount(down);
        await pay();
        await heading('Still confirming');
        site.answers(expired);
        const start = Date.now();
        const now = vi.spyOn(Date, 'now');
        for (const [n, after] of [0, 59_000].entries()) {
            now.mockReturnValue(start + after);
            await press('Check again');
            await waitFor(() => expect(site.submits()).toHaveLength(n + 2));
            await heading('Still confirming');
            inDoubt();
        }
        now.mockReturnValue(start + 61_000);
        await press('Check again');
        await heading('Could not subscribe');
        expect(said()).toContain('Nothing was charged.');
        now.mockRestore();
    });

    it('asks once more before it replaces a transaction said expired', async () => {
        const site = mount(down);
        await pay();
        await heading('Still confirming');
        site.answers(() => refusal(409, 'transaction_expired', 'Expired.'));
        await press('Check again');
        await waitFor(() => expect(site.submits()).toHaveLength(3));
        await heading('Still confirming');
        inDoubt();
        await found(site);
    });

    it('is in doubt from the first when the server may have sent it twice', async () => {
        const start = Date.now();
        const now = vi.spyOn(Date, 'now');
        const site = mount(() => {
            now.mockReturnValue(start + 10_500);
            return refusal(400, 'not_our_transaction', 'Not ours.');
        });
        await pay();
        await heading('Still confirming');
        inDoubt();
        now.mockRestore();
        await found(site);
    });

    it('is a plain refusal when it comes at once: a wallet that changed the transaction', async () => {
        mount(() => refusal(400, 'not_our_transaction', 'Not ours.'));
        await pay();
        await heading('Could not subscribe');
        expect(said()).toContain('Nothing was charged.');
    });
});

describe('the first submit', () => {
    it.each<[string, Handler]>([
        ['a 429, which the server may have sent before', () => refusal(429, 'rate_limited', 'No.')],
        ['a 408', () => html(408)],
        ['a page instead of JSON', () => html(200)],
        [
            'another submit of it being signed',
            () => refusal(409, 'subscription_changed', 'In a moment.'),
        ],
    ])('is in doubt on %s', async (_, answer) => {
        const site = mount(answer);
        await pay();
        await heading('Still confirming');
        inDoubt();
        await found(site);
    });

    it('is not on a 401: the site let nothing through', async () => {
        mount(() => refusal(401, 'unauthenticated', 'Sign in first.'));
        await pay();
        await heading('Sign in first');
        expect(said()).toContain('Nothing was charged.');
    });
});

describe('every way out of the window, and back', () => {
    it('is asked first when the window is opened again', async () => {
        const site = mount(down);
        await pay();
        await heading('Still confirming');
        await close();

        await open();
        await heading('Still confirming');
        inDoubt();
        expect(said()).toContain(
            'Your last payment for this plan got no answer. Check what became of it before you pay again.',
        );
        // Opened, not sent: only a click sends anything.
        expect(site.submits()).toHaveLength(1);
        await found(site);
    });

    it('waits for the same answer when closed while it was on its way', async () => {
        let answer!: (response: Response) => void;
        const site = mount(() => new Promise<Response>((resolve) => (answer = resolve)), {
            [READ]: () => json(200, { subscription: subscription({ status: 'pending' }) }),
        });
        await pay();
        await heading('Confirming on Solana');
        await close();

        await open();
        await heading('Confirming on Solana');
        expect(site.submits()).toHaveLength(1);
        await act(async () => answer(paid()));
        await heading('You are subscribed');
        expect(site.submits()).toHaveLength(1);
        expect(site.onSubscribed).toHaveBeenCalledTimes(1);

        await press('Done');
        expect(await screen.findByRole('button', { name: 'Subscribed' })).toBeTruthy();
    });

    it('tells the page when it is opened again, and closed before anything is known', async () => {
        let answer!: (response: Response) => void;
        let read!: (response: Response) => void;
        const site = mount(() => new Promise<Response>((resolve) => (answer = resolve)), {
            [READ]: () => new Promise<Response>((resolve) => (read = resolve)),
        });
        await pay();
        await heading('Confirming on Solana');
        await close();
        await open();
        await waitFor(() => expect(read).toBeTruthy());
        await close();
        await act(async () => read(json(200, { subscription: subscription() })));
        await act(async () => answer(paid()));
        // Closed: whose it is, once more, as somebody else may have signed in.
        await act(async () => read(json(200, { subscription: subscription() })));

        await waitFor(() => expect(site.onSubscribed).toHaveBeenCalledTimes(1));
        expect(await screen.findByRole('button', { name: 'Subscribed' })).toBeTruthy();
    });

    it('tells once under StrictMode too', async () => {
        let answer!: (response: Response) => void;
        const read = () => json(200, { subscription: subscription({ status: 'pending' }) });
        const site = mount(
            () => new Promise<Response>((resolve) => (answer = resolve)),
            { [READ]: read },
            true,
        );
        await pay();
        await heading('Confirming on Solana');
        await close();
        await open();
        await heading('Confirming on Solana');
        await act(async () => answer(paid()));

        await heading('You are subscribed');
        expect(site.submits()).toHaveLength(1);
        expect(site.onSubscribed).toHaveBeenCalledTimes(1);
    });

    it('learns the end of it with the window closed', async () => {
        let answer!: (response: Response) => void;
        const site = mount(() => new Promise<Response>((resolve) => (answer = resolve)), {
            [READ]: () => json(200, { subscription: subscription({ status: 'pending' }) }),
        });
        await pay();
        await heading('Confirming on Solana');
        await close();
        await act(async () => answer(refusal(409, 'transaction_refused', 'Refused.')));

        await open();
        expect(await screen.findByRole('button', { name: 'Continue with a wallet' })).toBeTruthy();
        expect(site.onSubscribed).not.toHaveBeenCalled();
    });

    it('is kept when the page of a one-page site is left and found again', async () => {
        const site = mount(down);
        await pay();
        await heading('Still confirming');
        site.show({ page: false });
        site.show({ page: true });

        await open();
        await heading('Still confirming');
        inDoubt();
        await found(site);
    });

    it('is kept over a reload, then checked with no wallet at hand', async () => {
        const site = mount(down);
        await pay();
        await heading('Still confirming');
        // What a reload leaves: the tab's storage, and nothing of the page.
        site.show({ page: false });
        forgetSends();
        site.show({ page: true });

        await open();
        await heading('Still confirming');
        inDoubt();
        await found(site);
        expect(said()).toContain('Wa11…1111');
    });

    it('starts again from the wallets when it expired over a reload', async () => {
        const site = mount(down);
        await pay();
        await heading('Still confirming');
        site.show({ page: false });
        forgetSends();
        site.show({ page: true });
        await open();
        site.answers(() =>
            json(201, {
                subscription: subscription({ status: 'pending', access: false }),
                reason: 'Expired.',
                reason_code: 'transaction_expired',
            }),
        );
        await press('Check again');

        await heading('Transaction expired');
        // It was sent: a node behind says as much of one that landed.
        expect(said()).not.toContain('Nothing was charged');
        expect(screen.queryByRole('button', { name: 'Use another wallet' })).toBeNull();
        await press('Try again');
        await heading('Connect a wallet');
    });

    it('is kept per plan when the button changes its own', async () => {
        const site = mount(down);
        await pay();
        await heading('Still confirming');
        await close();

        site.show({ slug: 'team' });
        await open();
        await heading('Team');
        await close();

        site.show({ slug: 'pro' });
        await open();
        await heading('Still confirming');
        inDoubt();
    });

    it('is not said unpaid when the plan cannot be read meanwhile', async () => {
        let readable = true;
        mount(down, {
            'GET /plans/pro': () => (readable ? json(200, plan) : html(503)),
        });
        await pay();
        await heading('Still confirming');
        await close();
        readable = false;
        await open();

        await waitFor(() => expect(said()).toContain('Payment may be pending.'));
        expect(said()).not.toContain('Nothing was charged');
    });

    it('is checked all the same when the plan was taken down', async () => {
        let listed = true;
        const site = mount(down, {
            'GET /plans/pro': () =>
                listed ? json(200, plan) : refusal(404, 'plan_not_found', 'No such plan.'),
        });
        await pay();
        await heading('Still confirming');
        await close();
        listed = false;
        await open();
        await heading('Still confirming');
        inDoubt();
        await found(site);
    });

    it('is forgotten when the page clears the storage, as its customer signs out', async () => {
        const site = mount(down);
        await pay();
        await heading('Still confirming');
        await close();
        sessionStorage.clear();

        await open();
        expect(await screen.findByRole('button', { name: 'Continue with a wallet' })).toBeTruthy();
        expect(site.submits()).toHaveLength(1);
    });
});

describe('two tabs on the same plan', () => {
    it('never says unpaid what the first tab paid, once the second had one built', async () => {
        // As Mesub does: a submit is weighed against the transaction built last, before anything.
        let last = '';
        let builds = 0;
        const landed: string[] = [];
        const site = mount(
            (body) => {
                const { transaction } = body as { transaction: string };
                if (!atob(transaction).endsWith(last)) {
                    return refusal(400, 'not_our_transaction', 'This is not the transaction.');
                }
                landed.push(transaction);
                return landed.length === 1 ? html(504) : paid();
            },
            {
                'POST /subscriptions': () => {
                    last = `built ${++builds}`;
                    return json(201, { ...prepared(), transaction: btoa(last) });
                },
            },
        );
        await pay();
        await heading('Still confirming');
        expect(landed).toHaveLength(1);
        await close();
        // A tab has its own storage and its own copy of the page.
        const first = { ...sessionStorage };
        const other = () => {
            sessionStorage.clear();
            forgetSends();
        };
        other();
        await open();
        await press('Continue with a wallet');
        await press(/Fake Wallet/);
        await screen.findByRole('button', { name: 'Sign and pay 2 USDC' });
        expect(builds).toBe(2);
        await close();

        other();
        for (const [key, value] of Object.entries(first)) sessionStorage.setItem(key, value);
        await open();
        await heading('Still confirming');
        await press('Check again');
        await waitFor(() => expect(site.submits()).toHaveLength(2));
        await heading('Still confirming');
        inDoubt();
        expect(landed).toHaveLength(1);
        await found(site, 2);
    });
});

describe('another customer on the same tab', () => {
    const notTheirs: Handler = () =>
        refusal(404, 'subscription_not_found', 'No such subscription.');

    it('sees nothing of it, and is not kept from subscribing; its own customer finds it', async () => {
        let read = notTheirs;
        const site = mount(down, { [READ]: () => read(null) });
        await pay();
        await heading('Still confirming');
        await close();
        // Everything said from here on, in passing included.
        const texts: string[] = [];
        const watch = new MutationObserver(() => texts.push(document.body.innerHTML));
        watch.observe(document.body, { subtree: true, childList: true, characterData: true });
        await open();
        expect(await screen.findByRole('button', { name: 'Continue with a wallet' })).toBeTruthy();
        watch.disconnect();
        expect(texts.join()).not.toMatch(/last payment|View transaction|Confirming on Solana/);
        await close();

        read = () => json(200, { subscription: subscription({ status: 'pending' }) });
        await open();
        await heading('Still confirming');
        inDoubt();
        await found(site);
    });

    it('is told whose it is when they check it from a window left open', async () => {
        const site = mount(down);
        await pay();
        await heading('Still confirming');
        site.answers(notTheirs);
        await press('Check again');

        await heading('Made from another account');
        expect(said()).toContain(
            'This checkout was made from another account on this site. Sign in with that account to check it.',
        );
        expect(said()).not.toContain('Nothing was charged');
        expect(screen.queryByRole('link', { name: 'View transaction' })).toBeNull();
        expect(screen.queryByRole('button', { name: /Try again|another wallet|Back/ })).toBeNull();
    });

    describe('signed in while the window is closed', () => {
        /** The first customer pays and closes; `next` signs the second one in, then it is answered. */
        async function answeredAfter(mode: 'key' | 'fetch' | 'cookie', who: 'A' | 'B') {
            let signedIn = 'A';
            let answer!: (response: Response) => void;
            const routes = server(
                checkout({
                    'GET /plans/pro': () => json(200, plan),
                    'POST /subscriptions': () => json(201, prepared()),
                    [SUBMIT]: () => new Promise<Response>((resolve) => (answer = resolve)),
                    [READ]: () =>
                        signedIn === 'A'
                            ? json(200, { subscription: subscription() })
                            : notTheirs(null),
                }),
            );
            const session = () => (url: string, init: RequestInit) => routes(url, init);
            const first = session();
            const onSubscribed = vi.fn();
            let next!: () => void;
            function Site() {
                const [at, setAt] = useState({ customer: 'A', fetch: first });
                next = () =>
                    act(() => {
                        signedIn = who;
                        setAt({ customer: who, fetch: mode === 'fetch' ? session() : first });
                    });
                return (
                    <MesubProvider
                        key={mode === 'key' ? at.customer : 'site'}
                        endpoint={ENDPOINT}
                        fetch={at.fetch}
                    >
                        <SubscribeButton plan="pro" onSubscribed={onSubscribed} />
                    </MesubProvider>
                );
            }
            registerWallet();
            render(<Site />);
            await pay();
            await heading('Confirming on Solana');
            await close();
            next();
            await act(async () => answer(paid()));
            await act(() => new Promise<void>((resolve) => setTimeout(resolve, 50)));
            return onSubscribed;
        }

        it.each(['key', 'fetch', 'cookie'] as const)(
            'is told nothing of it, nor is their page (%s)',
            async (mode) => {
                const onSubscribed = await answeredAfter(mode, 'B');
                expect(onSubscribed).not.toHaveBeenCalled();
                expect(screen.queryByRole('button', { name: 'Subscribed' })).toBeNull();
                await open();
                expect(
                    await screen.findByRole('button', { name: 'Continue with a wallet' }),
                ).toBeTruthy();
            },
        );

        it('is told nothing of it when they sign in while it is asked whose it is', async () => {
            let answer!: (response: Response) => void;
            const reads: ((response: Response) => void)[] = [];
            const routes = server(
                checkout({
                    'GET /plans/pro': () => json(200, plan),
                    'POST /subscriptions': () => json(201, prepared()),
                    [SUBMIT]: () => new Promise<Response>((resolve) => (answer = resolve)),
                    [READ]: () => new Promise<Response>((resolve) => reads.push(resolve)),
                }),
            );
            const session = () => (url: string, init: RequestInit) => routes(url, init);
            const first = session();
            const onSubscribed = vi.fn();
            let signIn!: () => void;
            function Site() {
                const [fetch, setFetch] = useState(() => first);
                signIn = () => act(() => setFetch(() => session()));
                return (
                    <MesubProvider endpoint={ENDPOINT} fetch={fetch}>
                        <SubscribeButton plan="pro" onSubscribed={onSubscribed} />
                    </MesubProvider>
                );
            }
            registerWallet();
            render(<Site />);
            await pay();
            await heading('Confirming on Solana');
            await close();
            await act(async () => answer(paid()));
            await waitFor(() => expect(reads).toHaveLength(1));
            signIn();
            await act(async () => reads[0]!(json(200, { subscription: subscription() })));
            await waitFor(() => expect(reads).toHaveLength(2));
            await act(async () => reads[1]!(notTheirs(null) as Response));

            expect(onSubscribed).not.toHaveBeenCalled();
            expect(screen.queryByRole('button', { name: 'Subscribed' })).toBeNull();
        });

        it.each([true, false])(
            'is told under a fetch written in place, on a page that keeps drawing (closed: %s)',
            async (closed) => {
                const routes = server(
                    checkout({
                        'GET /plans/pro': () => json(200, plan),
                        'POST /subscriptions': () => json(201, prepared()),
                        [SUBMIT]: () => later(60, paid()),
                        [READ]: () => later(60, json(200, { subscription: subscription() })),
                    }),
                );
                const later = (ms: number, response: Response) =>
                    new Promise<Response>((resolve) => setTimeout(() => resolve(response), ms));
                const onSubscribed = vi.fn();
                function Page() {
                    const [, setDrawn] = useState(0);
                    useEffect(() => {
                        const timer = setInterval(() => setDrawn((now) => now + 1), 20);
                        return () => clearInterval(timer);
                    }, []);
                    return (
                        <MesubProvider endpoint={ENDPOINT} fetch={(url, init) => routes(url, init)}>
                            <SubscribeButton plan="pro" onSubscribed={onSubscribed} />
                        </MesubProvider>
                    );
                }
                registerWallet();
                render(<Page />);
                await pay();
                await heading('Confirming on Solana');
                if (closed) await close();

                await waitFor(() => expect(onSubscribed).toHaveBeenCalledTimes(1));
                if (!closed) await heading('You are subscribed');
            },
        );

        it('is told to the one who made it, their token renewed meanwhile', async () => {
            const onSubscribed = await answeredAfter('fetch', 'A');
            expect(onSubscribed).toHaveBeenCalledTimes(1);
            expect(screen.getByRole('button', { name: 'Subscribed' })).toBeTruthy();
        });
    });

    describe('when its answer comes in after they signed in', () => {
        const nobodyKnows: Handler = () => html(502);
        const theirs = () => json(200, { subscription: subscription() });

        /** Paid, closed before the answer, then opened while nobody can say whose it is. */
        async function reopened() {
            let read = nobodyKnows;
            let answer!: (response: Response) => void;
            const site = mount(() => new Promise<Response>((resolve) => (answer = resolve)), {
                [READ]: () => read(null),
            });
            await pay();
            await waitFor(() => expect(site.submits()).toHaveLength(1));
            await close();
            await open();
            await heading('Confirming on Solana');
            return {
                site,
                arrives: (response: Response, next: Handler) => {
                    read = next;
                    answer(response);
                },
            };
        }

        it.each([
            ['paid', paid],
            ['refused', () => refusal(409, 'transaction_refused', 'Refused.')],
        ])('shows and tells nothing of it without proof: %s', async (_, response) => {
            const { site, arrives } = await reopened();
            arrives(response(), nobodyKnows);

            await heading('Still confirming');
            inDoubt();
            expect(screen.queryByRole('link', { name: 'View transaction' })).toBeNull();
            expect(site.onSubscribed).not.toHaveBeenCalled();
            expect(site.submits()).toHaveLength(1);
        });

        it('leaves them to subscribe once it is known not to be theirs', async () => {
            const { site, arrives } = await reopened();
            arrives(paid(), notTheirs);

            expect(
                await screen.findByRole('button', { name: 'Continue with a wallet' }),
            ).toBeTruthy();
            expect(site.onSubscribed).not.toHaveBeenCalled();
        });

        it('is shown and told once to the one who made it', async () => {
            const { site, arrives } = await reopened();
            arrives(paid(), theirs);

            await heading('You are subscribed');
            expect(site.onSubscribed).toHaveBeenCalledTimes(1);
        });
    });

    it('shows no transaction while nobody can say whose it is', async () => {
        mount(down, { [READ]: () => refusal(401, 'unauthenticated', 'Sign in first.') });
        await pay();
        await heading('Still confirming');
        expect(screen.getByRole('link', { name: 'View transaction' })).toBeTruthy();
        await close();
        await open();
        await heading('Still confirming');
        inDoubt();
        expect(screen.queryByRole('link', { name: 'View transaction' })).toBeNull();
    });
});

describe('a subscription that moved on since its submit', () => {
    const moved: Handler = () => refusal(409, 'not_awaiting_signature', 'Not awaiting.');
    const row = (status: string) => () =>
        json(200, { subscription: { ...subscription(), status }, upcoming: [], payments: [] });

    it('is the one paid, when it reads so', async () => {
        const site = mount(moved, { [READ]: row('trialing') });
        await pay();
        await heading('Your free trial has started');
        await waitFor(() => expect(site.onSubscribed).toHaveBeenCalledTimes(1));
    });

    it.each(['superseded', 'ended', 'stopped', 'cancelled'] as const)(
        'is not told as new when it is %s by then',
        async (status) => {
            const over = subscription({ status, access: false, next_charge_at: null });
            const site = mount(moved, { [READ]: () => json(200, { subscription: over }) });
            await pay();
            await heading('This subscription has ended');
            expect(said()).toContain('This subscription was made, and has ended since.');
            expect(said()).not.toContain('Nothing was charged');
            expect(site.onSubscribed).not.toHaveBeenCalled();
            fireEvent.click(screen.getAllByRole('button', { name: 'Close' })[0]!);
            expect(await screen.findByRole('button', { name: 'Subscribe' })).toBeTruthy();
        },
    );

    it('says that it gives no access when its next payment is late by then', async () => {
        const late = subscription({ status: 'unpaid', access: false, payment_status: 'late' });
        const site = mount(moved, { [READ]: () => json(200, { subscription: late }) });
        await pay();
        await heading('This subscription gives no access');
        expect(said()).toContain('This subscription was made, but it gives no access right now.');
        expect(site.onSubscribed).not.toHaveBeenCalled();
    });

    it('never landed, when it expired', async () => {
        mount(moved, { [READ]: row('expired') });
        await pay();
        await heading('Could not subscribe');
        expect(said()).toContain('This checkout expired. Try again for a new one.');
        expect(said()).toContain('Nothing was charged.');
    });

    it('promises nothing when it failed, nor another try', async () => {
        mount(moved, { [READ]: row('failed') });
        await pay();
        await heading('Something went wrong after the payment');
        expect(said()).toContain('Contact Fraise before you pay again.');
        expect(said()).not.toContain('Nothing was charged');
        expect(screen.queryByRole('button', { name: /Try again|another wallet/ })).toBeNull();
    });

    it.each<[string, Handler]>([
        ['still pending', row('pending')],
        ['unreadable', () => html(502)],
    ])('stays in doubt when it is %s', async (_, read) => {
        mount(moved, { [READ]: read });
        await pay();
        await heading('Still confirming');
        inDoubt();
    });
});

describe('Manage, once the wallet sent it', () => {
    const CONFIRM = 'POST /subscriptions/sub_1/cancel/confirm';

    async function cancel(confirm: Handler, overrides: Record<string, Handler> = {}) {
        let answer = confirm;
        const fetch = server({
            'GET /plans/pro': () => json(200, plan),
            'GET /subscriptions': () => json(200, { subscriptions: [subscription()] }),
            'POST /subscriptions/sub_1/cancel': () =>
                json(201, { transaction: TX_BASE64, last_valid_block_height: '100' }),
            [CONFIRM]: (body) => answer(body),
            ...overrides,
        });
        const wallet = registerWallet({ connected: true });
        render(
            <MesubProvider endpoint={ENDPOINT} fetch={fetch}>
                <ManageSubscriptions />
            </MesubProvider>,
        );
        await press('Cancel');
        await press('Cancel subscription');
        return { fetch, wallet, answers: (next: Handler) => (answer = next) };
    }
    const cancelled = () =>
        json(201, { subscription: subscription({ status: 'cancelled', next_charge_at: null }) });

    it.each<[string, Handler]>([
        ['a 401', () => refusal(401, 'unauthenticated', 'Sign in first.')],
        ["a 403 of the site's own", () => refusal(403, 'forbidden', 'No.')],
        ['a 404 page', () => html(404)],
        ['a 429', () => refusal(429, 'rate_limited', 'Too many.')],
        ['a sign-in page', () => html(200)],
        ['a 502', () => html(502)],
    ])('keeps its signature and the check on %s', async (_, next) => {
        const site = await cancel(next);
        await heading('Still confirming');
        expect(said()).toContain('The transaction may still land.');
        expect(said()).not.toContain('Nothing changed');
        expect(screen.getByRole('link', { name: 'View transaction' })).toBeTruthy();

        site.answers(cancelled);
        await press('Check again');
        await heading('Subscription cancelled');
        const sent = bodies(site.fetch, CONFIRM);
        expect(sent[1]).toEqual(sent[0]);
        expect(site.wallet.signAndSendTransaction).toHaveBeenCalledTimes(1);
    });

    it('says what Mesub refused, and nothing of what the wallet sent', async () => {
        await cancel(() => refusal(409, 'subscription_ended', 'It ended already.'));
        await heading('Could not confirm it');
        expect(said()).toContain('It ended already.');
        expect(said()).not.toContain('Nothing changed');
    });

    it('does not say that nothing changed on a reason that says otherwise', async () => {
        await cancel(() =>
            json(201, {
                subscription: subscription(),
                reason: 'This subscription moved on meanwhile.',
                reason_code: 'subscription_changed',
            }),
        );
        await heading('It did not go through');
        expect(said()).not.toContain('Nothing changed');
    });

    it('keeps a transaction signed only in doubt too, once a submit got no answer', async () => {
        const SIGNED = 'POST /subscriptions/sub_1/cancel/submit';
        let answer: Handler = () => html(504);
        const site = await cancel(never, {
            'POST /subscriptions/sub_1/cancel': () =>
                json(201, {
                    transaction: TX_BASE64,
                    last_valid_block_height: '100',
                    signs_first: true,
                }),
            [SIGNED]: (body) => answer(body),
        });
        await heading('Still confirming');
        for (const next of [
            () => refusal(401, 'unauthenticated', 'Sign in first.'),
            () => refusal(429, 'rate_limited', 'Too many.'),
            () => html(404),
        ]) {
            answer = next;
            const before = bodies(site.fetch, SIGNED).length;
            await press('Check again');
            await waitFor(() => expect(bodies(site.fetch, SIGNED)).toHaveLength(before + 1));
            await heading('Still confirming');
            expect(said()).not.toContain('Nothing changed');
        }
        answer = cancelled;
        await press('Check again');
        await heading('Subscription cancelled');
        expect(site.wallet.signTransaction).toHaveBeenCalledTimes(1);
        expect(made(site.fetch)).not.toContain(CONFIRM);
    });
});
