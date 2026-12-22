import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { BuyButton, MesubProvider, SubscribeButton } from '../src';
import {
    checkout,
    ENDPOINT,
    json,
    never,
    plan,
    prepared,
    refusal,
    server,
    subscription,
    type Handler,
} from './helpers';
import { registerWallet } from './wallets';

/** What a button keeps when what it is about, or the page around it, changes. */

const press = async (name: string | RegExp) =>
    fireEvent.click(await screen.findByRole('button', { name }));

describe('a SubscribeButton whose plan changes', () => {
    let swap!: (plan: string) => void;
    function Site() {
        const [slug, setSlug] = useState('pro');
        swap = (next) => act(() => setSlug(next));
        return <SubscribeButton plan={slug} />;
    }
    function mount(submit: Handler = () => json(201, { subscription: subscription() })) {
        registerWallet();
        render(
            <MesubProvider
                endpoint={ENDPOINT}
                fetch={server(
                    checkout({
                        'GET /plans/pro': () => json(200, plan),
                        'POST /subscriptions': () => json(201, prepared()),
                        'POST /subscriptions/sub_1/submit': submit,
                    }),
                )}
            >
                <Site />
            </MesubProvider>,
        );
    }
    const pay = async () => {
        await press('Subscribe');
        await press('Continue with a wallet');
        await press(/Fake Wallet/);
        await press('Sign and pay 2 USDC');
    };

    it('is not subscribed to the other plan, and still is to this one', async () => {
        mount();
        await pay();
        await press('Done');
        expect(await screen.findByRole('button', { name: 'Subscribed' })).toBeTruthy();

        swap('pro-year');
        const other = screen.getByRole<HTMLButtonElement>('button', { name: 'Subscribe' });
        expect(other.disabled).toBe(false);
        expect(document.querySelector('[data-mesub-receipt]')).toBeNull();

        swap('pro');
        expect(screen.getByRole('button', { name: 'Subscribed' })).toBeTruthy();
    });

    it('takes nothing of a payment that lands once it is about another', async () => {
        let answer!: (response: Response) => void;
        mount(() => new Promise<Response>((resolve) => (answer = resolve)));
        await pay();
        await screen.findByRole('heading', { name: 'Confirming on Solana' });
        swap('pro-year');
        await act(async () => answer(json(201, { subscription: subscription() })));
        await press('Done');

        expect(await screen.findByRole('button', { name: 'Subscribe' })).toBeTruthy();
    });
});

describe('a BuyButton whose offer changes', () => {
    const offer = (id: string, price: string) => ({
        id,
        name: id,
        description: null,
        project_name: 'Acme',
        logo_url: null,
        amount: '1',
        amount_display: price,
        decimals: 6,
        symbol: 'USDC',
        access_kind: 'lifetime',
        access_days: null,
        available: true,
    });

    function mount(first: Handler, second: Handler = () => json(200, offer('b', '7'))) {
        let swap!: (id: string) => void;
        function Site() {
            const [id, setId] = useState('a');
            swap = (next) => act(() => setId(next));
            return <BuyButton offer={id} target="same-tab" />;
        }
        const fetch = server({
            'GET /offers/a': () => json(200, offer('a', '5')),
            'GET /offers/b': second,
            'POST /offers/a/checkout': first,
        });
        render(
            <MesubProvider endpoint={ENDPOINT} fetch={fetch}>
                <Site />
            </MesubProvider>,
        );
        return { swap: (id: string) => swap(id) };
    }

    it('drops the refusal and the price of the one before', async () => {
        const site = mount(() => refusal(409, 'lifetime_already_held', 'Held.'), never);
        await press('Buy for 5 USDC');
        await screen.findByRole('alert');

        site.swap('b');
        expect(screen.queryByRole('alert')).toBeNull();
        expect(screen.getByRole('button').textContent).toBe('Buy');
    });

    it('can be bought again once the browser gives the page back', async () => {
        const assign = vi.spyOn(window.location, 'assign').mockImplementation(() => undefined);
        mount(() => json(201, { url: 'https://mesub.test/pay' }));
        await press('Buy for 5 USDC');
        await waitFor(() => expect(assign).toHaveBeenCalled());
        expect(screen.getByRole('button').textContent).toBe('Opening checkout');

        const back = (persisted: boolean) =>
            act(() => {
                const event = new Event('pageshow');
                Object.defineProperty(event, 'persisted', { value: persisted });
                window.dispatchEvent(event);
            });
        // A page loaded anew says so too: nothing to undo.
        back(false);
        expect(screen.getByRole('button').textContent).toBe('Opening checkout');
        back(true);
        expect(screen.getByRole('button').textContent).toBe('Buy for 5 USDC');
        expect(within(document.body).queryByRole('alert')).toBeNull();
        assign.mockRestore();
    });
});
