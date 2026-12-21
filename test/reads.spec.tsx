import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import {
    ManageSubscriptions,
    MesubProvider,
    MesubPurchases,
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
