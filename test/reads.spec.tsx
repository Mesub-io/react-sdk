import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import {
    ManageButton,
    ManageSubscriptions,
    MesubProvider,
    MesubPurchases,
    usePurchases,
    useSubscriptions,
    type MesubPurchase,
    type MesubSubscription,
} from '../src';
import {
    ENDPOINT,
    json,
    made,
    plan,
    refusal,
    server,
    subscription,
    TX_BASE64,
    type Handler,
} from './helpers';
import { registerWallet } from './wallets';

/** What is read again, when, and whose answer it is. */

const LIST = 'GET /subscriptions';
const late = (overrides: Partial<MesubSubscription> = {}) =>
    subscription({ status: 'unpaid', payment_status: 'late', ...overrides });
const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

describe('after a Pay now', () => {
    async function pay(retry: Handler = () => json(202, { subscription: late() })) {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        let read: Handler = () => json(200, { subscriptions: [late()] });
        const fetch = server({
            'GET /plans/pro': () => json(200, plan),
            [LIST]: (body) => read(body),
            'POST /subscriptions/sub_1/retry': retry,
        });
        const view = render(
            <MesubProvider endpoint={ENDPOINT} fetch={fetch}>
                <ManageSubscriptions />
            </MesubProvider>,
        );
        fireEvent.click(await screen.findByRole('button', { name: 'Pay now' }));
        await waitFor(() => expect(made(fetch)).toContain('POST /subscriptions/sub_1/retry'));
        return {
            view,
            serves: (next: Handler) => (read = next),
            reads: () => made(fetch).filter((call) => call === LIST).length,
        };
    }

    it('shows the payment once it lands, then stops reading', async () => {
        const site = await pay();
        await screen.findByText(/Payment sent/);
        await wait(6_000);
        expect(screen.getByText('Payment late')).toBeTruthy();

        site.serves(() => json(200, { subscriptions: [subscription()] }));
        await wait(10_000);
        expect(screen.getByText('Active')).toBeTruthy();
        const reads = site.reads();
        await wait(60_000);
        expect(site.reads()).toBe(reads);
    });

    it('keeps the list on screen when such a read fails', async () => {
        const site = await pay();
        site.serves(() => refusal(503, 'unavailable', 'Down.'));
        await wait(6_000);

        expect(screen.getByText('Payment late')).toBeTruthy();
        expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    });

    it('reads nothing more once the list is gone', async () => {
        const site = await pay();
        await screen.findByText(/Payment sent/);
        const reads = site.reads();
        site.view.unmount();
        await wait(70_000);
        expect(site.reads()).toBe(reads);
    });

    it('shows each of two payments, the first to be sent the last to land', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        const paid = new Set<string>();
        const row = (id: string) => (paid.has(id) ? subscription({ id }) : late({ id }));
        const fetch = server({
            'GET /plans/pro': () => json(200, plan),
            [LIST]: () => json(200, { subscriptions: [row('sub_1'), row('sub_2')] }),
            'POST /subscriptions/sub_1/retry': () => json(202, { subscription: late() }),
            'POST /subscriptions/sub_2/retry': () => json(202, { subscription: late() }),
        });
        render(
            <MesubProvider endpoint={ENDPOINT} fetch={fetch}>
                <ManageSubscriptions />
            </MesubProvider>,
        );
        const buttons = await screen.findAllByRole('button', { name: 'Pay now' });
        fireEvent.click(buttons[0]!);
        await wait(2_000);
        fireEvent.click(buttons[1]!);
        await wait(3_000);
        paid.add('sub_2');
        await wait(8_000);
        expect(screen.getAllByText('Active')).toHaveLength(1);
        paid.add('sub_1');
        await wait(60_000);
        expect(screen.getAllByText('Active')).toHaveLength(2);
    });

    it('shows it when `fetch` changed meanwhile, for the same customer', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        let row = late();
        let answer!: (response: Response) => void;
        const as = () =>
            server({
                'GET /plans/pro': () => json(200, plan),
                [LIST]: () => json(200, { subscriptions: [row] }),
                'POST /subscriptions/sub_1/retry': () =>
                    new Promise<Response>((resolve) => (answer = resolve)),
            });
        const site = (fetch: ReturnType<typeof as>) => (
            <MesubProvider endpoint={ENDPOINT} fetch={fetch}>
                <ManageSubscriptions />
            </MesubProvider>
        );
        const { rerender } = render(site(as()));
        fireEvent.click(await screen.findByRole('button', { name: 'Pay now' }));
        await waitFor(() => expect(answer).toBeTruthy());
        rerender(site(as()));
        await act(async () => answer(json(202, { subscription: late() })));
        await wait(2_000);
        rerender(site(as()));
        await wait(2_000);
        row = subscription();
        await wait(60_000);
        expect(screen.getByText('Active')).toBeTruthy();
    });

    it('reads again when it was paid meanwhile', async () => {
        const site = await pay(() => refusal(409, 'subscription_not_late', 'It is not late.'));
        site.serves(() => json(200, { subscriptions: [subscription()] }));
        await screen.findByText(/It is not late|Active/);
        await wait(100);
        expect(site.reads()).toBeGreaterThan(1);
    });
});

it('hands each action its own subscription, not the one of a window closed before', async () => {
    registerWallet({ connected: true });
    const other = subscription({ id: 'sub_2' });
    let answer!: (response: Response) => void;
    const fetch = server({
        'GET /plans/pro': () => json(200, plan),
        [LIST]: () => json(200, { subscriptions: [subscription(), other] }),
        'POST /subscriptions/sub_1/cancel': () =>
            json(201, { transaction: TX_BASE64, last_valid_block_height: '100' }),
        'POST /subscriptions/sub_1/cancel/confirm': () =>
            new Promise<Response>((resolve) => (answer = resolve)),
    });
    const came: Record<string, MesubSubscription | null> = {};
    function Rows() {
        const { subscriptions, manage } = useSubscriptions();
        return subscriptions.map(({ id }) => (
            <button key={id} onClick={() => void manage(id).then((now) => (came[id] = now))}>
                {id}
            </button>
        ));
    }
    render(
        <MesubProvider endpoint={ENDPOINT} fetch={fetch}>
            <Rows />
        </MesubProvider>,
    );
    const leave = (name: string) =>
        fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name }));

    fireEvent.click(await screen.findByRole('button', { name: 'sub_1' }));
    leave('Cancel subscription');
    await screen.findByRole('heading', { name: 'Confirming on Solana' });
    leave('Close');
    fireEvent.click(await screen.findByRole('button', { name: 'sub_2' }));
    await act(async () =>
        answer(json(201, { subscription: subscription({ status: 'cancelled' }) })),
    );
    leave('Keep it');

    await waitFor(() => expect(came).toHaveProperty('sub_2'));
    expect(came).toEqual({ sub_1: null, sub_2: null });
});

it('keeps the purchases of who is signed in now, whichever answer comes last', async () => {
    const bought = (name: string): MesubPurchase => ({
        id: name,
        offer: { id: name, name },
        project_name: 'Acme',
        logo_url: null,
        amount: '1',
        amount_display: '1',
        decimals: 6,
        symbol: 'USDC',
        access_kind: 'lifetime',
        access_until: null,
        paid_at: new Date().toISOString(),
        tx_id: null,
    });
    const list = (name: string) => json(200, { purchases: [bought(name)], has_more: false });
    let first!: (response: Response) => void;
    const as = (read: Handler) => server({ 'GET /purchases': read });
    const site = (fetch: ReturnType<typeof as>) => (
        <MesubProvider endpoint={ENDPOINT} fetch={fetch}>
            <MesubPurchases />
        </MesubProvider>
    );
    const { rerender } = render(
        site(as(() => new Promise<Response>((resolve) => (first = resolve)))),
    );
    rerender(site(as(() => list("B's own"))));
    await screen.findByText("B's own");
    await act(async () => first(list("A's own")));

    expect(screen.getByText("B's own")).toBeTruthy();
    expect(screen.queryByText("A's own")).toBeNull();
});

// However many reads came before: an answer asked for as somebody else is never shown.
describe.each(['subscriptions', 'purchases'] as const)('a late answer to a list: %s', (kind) => {
    const list = (name: string) =>
        kind === 'subscriptions'
            ? json(200, { subscriptions: [subscription({ plan: name })], has_more: false })
            : json(200, { purchases: [{ id: name, offer: { id: name, name } }], has_more: false });
    const answers: [string, () => Response][] = [
        ['served', () => list("A's late")],
        ['refused', () => refusal(503, 'unavailable', "A's error")],
        ['signed out', () => refusal(401, 'unauthenticated', 'Sign in.')],
    ];

    async function change(bList: Handler) {
        let reload!: () => Promise<void>;
        const seen: string[] = [];
        function Rows() {
            const held = useSubscriptions();
            const bought = usePurchases();
            reload = kind === 'subscriptions' ? held.reload : bought.reload;
            const { state, error } = kind === 'subscriptions' ? held : bought;
            const names =
                kind === 'subscriptions'
                    ? held.subscriptions.map((row) => row.plan)
                    : bought.purchases.map((row) => row.offer.name);
            const text = `${state} ${names.join()} ${error ?? ''}`.trim();
            seen.push(text);
            return <output>{text}</output>;
        }
        let answer!: (response: Response) => void;
        let left = 4;
        const as = (read: Handler) =>
            server({
                [LIST]: () => json(200, { subscriptions: [], has_more: false }),
                'GET /purchases': () => json(200, { purchases: [], has_more: false }),
                [kind === 'subscriptions' ? LIST : 'GET /purchases']: read,
            });
        const a = as(() =>
            left-- > 0 ? list("A's own") : new Promise<Response>((resolve) => (answer = resolve)),
        );
        const site = (fetch: typeof a) => (
            <MesubProvider endpoint={ENDPOINT} fetch={fetch}>
                <Rows />
            </MesubProvider>
        );
        const { rerender } = render(site(a));
        await screen.findByText("ready A's own");
        for (let read = 0; read < 3; read++) await act(() => reload());
        void reload();
        await waitFor(() => expect(answer).toBeTruthy());
        rerender(site(as(bList)));
        seen.length = 0;
        return { seen, late: (response: Response) => act(async () => answer(response)) };
    }

    it.each(answers)('shows nothing before the next customer’s own (%s)', async (_, say) => {
        let own!: (response: Response) => void;
        const site = await change(() => new Promise<Response>((resolve) => (own = resolve)));
        await site.late(say());
        await act(async () => own(list("B's own")));
        expect(await screen.findByText("ready B's own")).toBeTruthy();
        expect(site.seen.join()).not.toMatch(/late|error|signed-out/);
    });

    it.each(answers)('nor after it (%s)', async (_, say) => {
        const site = await change(() => list("B's own"));
        await screen.findByText("ready B's own");
        await site.late(say());
        expect(screen.getByText("ready B's own")).toBeTruthy();
        expect(site.seen.join()).not.toMatch(/late|error|signed-out/);
    });
});

describe('the customer changes while a Pay now is on its way', () => {
    const answers: [string, () => Response][] = [
        ['sent', () => json(202, { subscription: late() })],
        ['not late', () => refusal(409, 'subscription_not_late', 'It is not late.')],
    ];

    async function change(children: ReactNode, bList: Handler) {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        let answer!: (response: Response) => void;
        const a = server({
            'GET /plans/a': () => json(200, { ...plan, slug: 'a', name: "A's plan" }),
            [LIST]: () => json(200, { subscriptions: [late({ plan: 'a' })] }),
            'POST /subscriptions/sub_1/retry': () =>
                new Promise<Response>((resolve) => (answer = resolve)),
        });
        const b = server({
            'GET /plans/b': () => json(200, { ...plan, slug: 'b', name: "B's plan" }),
            [LIST]: bList,
        });
        const site = (fetch: typeof a) => (
            <MesubProvider endpoint={ENDPOINT} fetch={fetch}>
                {children}
            </MesubProvider>
        );
        const { rerender } = render(site(a));
        const opener = screen.queryByRole('button', { name: 'Manage' });
        if (opener) fireEvent.click(opener);
        fireEvent.click(await screen.findByRole('button', { name: 'Pay now' }));
        await waitFor(() => expect(made(a)).toContain('POST /subscriptions/sub_1/retry'));
        await screen.findAllByText("A's plan");
        const reads = made(a).filter((call) => call === LIST).length;
        rerender(site(b));
        return {
            reply: (response: Response) => act(async () => answer(response)),
            readsAsA: () => made(a).filter((call) => call === LIST).length - reads,
        };
    }
    const ofB = () => json(200, { subscriptions: [late({ id: 'sub_b', plan: 'b' })] });

    it.each(answers)(
        'shows nothing of the one before, once theirs is read (%s)',
        async (_, say) => {
            const site = await change(<ManageSubscriptions />, ofB);
            await screen.findByText("B's plan");
            await site.reply(say());
            await wait(100);
            expect(screen.queryByText("A's plan")).toBeNull();

            await wait(70_000);
            expect(screen.getByText("B's plan")).toBeTruthy();
            expect(screen.queryByText("A's plan")).toBeNull();
            expect(site.readsAsA()).toBe(0);
        },
    );

    it.each(answers)('nor when their own list is still on its way (%s)', async (_, say) => {
        let list!: (response: Response) => void;
        const site = await change(
            <ManageSubscriptions />,
            () => new Promise<Response>((resolve) => (list = resolve)),
        );
        await site.reply(say());
        await act(async () => list(ofB()));
        await wait(70_000);

        expect(screen.getByText("B's plan")).toBeTruthy();
        expect(screen.queryByText("A's plan")).toBeNull();
        expect(site.readsAsA()).toBe(0);
    });

    it('nor under the button of their own subscription', async () => {
        const site = await change(<ManageButton>Manage</ManageButton>, ofB);
        await screen.findByRole('heading', { name: "B's plan" });
        await site.reply(json(202, { subscription: late() }));
        await wait(100);

        expect(screen.getByRole('button', { name: 'Pay now' })).toHaveProperty('disabled', false);
        expect(screen.queryByText(/Payment sent/)).toBeNull();
    });

    it('hands out no row of the one before when their own list cannot be read', async () => {
        function Rows() {
            const { state, subscriptions } = useSubscriptions();
            return <output>{`${state}: ${subscriptions.map((row) => row.plan).join()}`}</output>;
        }
        await change(
            <>
                <ManageSubscriptions />
                <Rows />
            </>,
            () => refusal(503, 'unavailable', 'Down.'),
        );
        expect(await screen.findByText('error:')).toBeTruthy();
    });

    it('lets a reload kept from before neither read nor drop the new one', async () => {
        const kept: (() => Promise<void>)[] = [];
        function Rows() {
            const subscriptions = useSubscriptions();
            const purchases = usePurchases();
            kept.push(subscriptions.reload, purchases.reload);
            return <output>{subscriptions.subscriptions.map((row) => row.plan).join()}</output>;
        }
        const as = (name: string) =>
            server({
                [LIST]: () => json(200, { subscriptions: [subscription({ plan: name })] }),
                'GET /purchases': () => json(200, { purchases: [], has_more: false }),
            });
        const [a, b] = [as('a'), as('b')];
        const site = (fetch: typeof a) => (
            <MesubProvider endpoint={ENDPOINT} fetch={fetch}>
                <Rows />
            </MesubProvider>
        );
        const { rerender } = render(site(a));
        await screen.findByText('a');
        const [list, bought] = kept;
        const before = made(a).length;
        rerender(site(b));
        await act(async () => void (await Promise.all([list!(), bought!()])));

        expect(await screen.findByText('b')).toBeTruthy();
        expect(made(a)).toHaveLength(before);
    });
});
