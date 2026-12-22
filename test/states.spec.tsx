import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ManageButton, ManageSubscriptions, MesubProvider, type MesubSubscription } from '../src';
import { pickSubscription } from '../src/detail-logic';
import { moment } from '../src/format';
import { noteOf } from '../src/subscriptions';
import {
    bodies,
    ENDPOINT,
    json,
    made,
    plan,
    refusal,
    server,
    subscription,
    type Handler,
} from './helpers';
import { registerWallet } from './wallets';

/** What a subscription's state lets the widget say, and offer, without a trial. */

const DAY = 86_400_000;
const iso = (days: number) => new Date(Date.now() + days * DAY).toISOString();

function list(held: MesubSubscription[], overrides: Record<string, Handler> = {}) {
    const fetch = server({
        'GET /plans/pro': () => json(200, plan),
        'GET /subscriptions': () => json(200, { subscriptions: held }),
        'GET /subscriptions/sub_1': () =>
            json(200, { subscription: held[0], upcoming: [], payments: [] }),
        ...overrides,
    });
    registerWallet({ connected: true });
    render(
        <MesubProvider endpoint={ENDPOINT} fetch={fetch}>
            <ManageSubscriptions />
            <ManageButton />
        </MesubProvider>,
    );
    return fetch;
}
const card = async () => (await screen.findAllByRole('listitem'))[0]!;
const said = () => screen.getByRole('dialog').textContent ?? '';
const press = async (name: string) => fireEvent.click(await screen.findByRole('button', { name }));

describe('cancelling between two periods', () => {
    it.each([
        // Charges held back: the server lends the access until the grace ends.
        ['held back', { blocked_since: iso(-1), access_until: iso(29) }],
        // The renewal is due, or was paid since on a page left open.
        ['due', { access_until: iso(-0.1) }],
    ])('promises no access when the period paid is over: %s', async (_, state) => {
        list([subscription({ current_period_end: iso(-0.1), ...state })]);
        fireEvent.click(within(await card()).getByRole('button', { name: 'Cancel' }));

        expect(said()).toContain(
            'The period you paid for has ended, so this subscription may stop giving access now. Nothing more is charged.',
        );
        expect(said()).not.toContain('You keep access');
    });

    it('speaks of no access it could stop giving, on one that gives none', async () => {
        list([subscription({ current_period_end: iso(-0.1), access: false })]);
        fireEvent.click(within(await card()).getByRole('button', { name: 'Cancel' }));

        expect(said()).toContain('It stops now. Nothing more is charged.');
        expect(said()).not.toContain('giving access');
    });

    it('dates no access on the card of a cancelled one that gives none', async () => {
        const end = iso(5);
        list([
            subscription({
                status: 'cancelled',
                access: false,
                access_until: end,
                current_period_end: end,
                next_charge_at: null,
            }),
        ]);
        expect(within(await card()).queryByText('Access until')).toBeNull();
    });

    it('keeps its date while the period paid runs', async () => {
        const end = iso(5);
        list([subscription({ current_period_end: end, access_until: end })]);
        fireEvent.click(within(await card()).getByRole('button', { name: 'Cancel' }));

        expect(said()).toContain(`You keep access until ${moment(end)}. Nothing more is charged.`);
    });
});

describe('a parked one', () => {
    it('says it was cancelled, and that a resume brings no charge back', async () => {
        list([subscription({ status: 'cancelled', paused: true, next_charge_at: null })]);
        const item = await card();
        expect(within(item).getByText('Cancelled')).toBeTruthy();
        expect(item.textContent).not.toContain('Parked');

        await press('Manage subscription');
        const window = within(await screen.findByRole('dialog'));
        expect(await window.findByText('Cancelled')).toBeTruthy();
        expect(window.queryByText('Parked')).toBeNull();

        fireEvent.click(window.getByRole('button', { name: 'Resume subscription' }));
        await screen.findByRole('heading', { name: 'Resume Pro?' });
        expect(said()).toContain(
            'It runs again, but stays parked: nothing is charged while it is.',
        );
        expect(said()).not.toContain('Charges start again');
    });

    it.each([
        [true, 'Parked: nothing is charged while it is.'],
        [false, 'Parked: nothing is charged while it is. It gives no access.'],
    ])('says whether access is on: %s', async (access, note) => {
        list([subscription({ paused: true, access })]);
        const item = await card();
        expect(within(item).getByText('Parked')).toBeTruthy();
        expect(item.querySelector('[data-mesub-subscription-note]')!.textContent).toBe(note);
    });
});

it('says that it gives no access while payments are on hold past it', async () => {
    list([subscription({ blocked_since: iso(-9), access: false, access_until: null })]);
    expect((await card()).textContent).toContain(
        'Payments are on hold for now. There is nothing for you to do, but this subscription gives no access until they start again.',
    );
});

describe('a cancellation whose access is over', () => {
    const over = { status: 'cancelled', access: false, next_charge_at: null } as const;

    it('speaks of no missed payment to who paid them all', async () => {
        list([subscription({ ...over, payment_status: 'paid', closable: false })]);
        const { textContent } = await card();
        expect(textContent).toContain('Cancelled, and this subscription no longer gives access.');
        expect(textContent).not.toContain('missed');
    });

    it('still does to who missed one', async () => {
        list([subscription({ ...over, payment_status: 'none', closable: false })]);
        expect((await card()).textContent).toContain('Your last payment was missed');
    });
});

describe('one stopped for good', () => {
    const stopped = {
        status: 'stopped',
        stop_reason: 'authority_closed',
        access: false,
        closable: false,
    } as const;

    it('is cancelled first when Mesub paid its deposit', async () => {
        list([subscription({ ...stopped, deposit: { paid_by: 'mesub', comes_back_to: 'mesub' } })]);
        const item = await card();
        expect(within(item).getByRole('button', { name: 'Cancel' })).toBeTruthy();
        expect(item.textContent).toContain(
            'Cancel it, then close it once its current period ends, to be able to subscribe again.',
        );
    });

    it('offers nothing when the wallet did', async () => {
        list([
            subscription({ ...stopped, deposit: { paid_by: 'wallet', comes_back_to: 'wallet' } }),
        ]);
        expect(within(await card()).queryByRole('button')).toBeNull();
    });
});

describe('which one the Manage button opens', () => {
    const at = (id: string, status: MesubSubscription['status'], days: number) =>
        subscription({ id, status, created_at: iso(days) });

    it.each(['active', 'unpaid', 'trialing'] as const)(
        'is the %s one, over a newer one cancelled or stopped',
        (status) => {
            const rows = [
                at('new', 'cancelled', -1),
                at('mid', 'stopped', -2),
                at('a', status, -9),
            ];
            expect(pickSubscription(rows)!.id).toBe('a');
        },
    );

    it('is the cancelled one over a newer one that ended', () => {
        expect(pickSubscription([at('new', 'ended', -1), at('old', 'cancelled', -9)])!.id).toBe(
            'old',
        );
    });
});

it('reads the list again when the action was done elsewhere', async () => {
    let row = subscription();
    const fetch = list([], {
        'GET /subscriptions': () => json(200, { subscriptions: [row] }),
        'POST /subscriptions/sub_1/cancel': () => {
            // Mesub records what the chain says as it refuses.
            row = subscription({ status: 'cancelled', next_charge_at: null });
            return refusal(409, 'subscription_cancelled', 'It is cancelled already.');
        },
    });
    fireEvent.click(within(await card()).getByRole('button', { name: 'Cancel' }));
    await press('Cancel subscription');
    await screen.findByRole('heading', { name: 'Cannot cancel it' });

    await waitFor(async () => expect(within(await card()).getByText('Cancelled')).toBeTruthy());
    expect(made(fetch).filter((call) => call === 'GET /subscriptions')).toHaveLength(2);
    expect(bodies(fetch, 'POST /subscriptions/sub_1/cancel')).toHaveLength(1);
});

describe('one that gives no access, to a customer a purchase may let in', () => {
    const over: [string, Partial<MesubSubscription>][] = [
        ...['out_of_retries', 'retry_deadline_passed', 'authority_closed', 'merchant'].map(
            (stop_reason): [string, Partial<MesubSubscription>] => [
                `stopped, ${stop_reason}`,
                { status: 'stopped', stop_reason: stop_reason as never },
            ],
        ),
        ['parked', { paused: true }],
        ['on hold', { blocked_since: iso(-1) }],
        ['late', { status: 'unpaid', payment_status: 'late', retry_deadline: iso(1) }],
        ['cancelled, paid up', { status: 'cancelled', payment_status: 'paid' }],
        ['cancelled, a payment missed', { status: 'cancelled', payment_status: 'late' }],
    ];

    it.each(over)('speaks of the subscription only: %s', (_, state) => {
        const row = { ...subscription({ access: false, ...state }), action: null, payable: false };
        const note = noteOf(row);
        expect(note).toMatch(/(this subscription|it) (no longer gives|gives no) access/i);
        expect(note).not.toMatch(/your access|you have no access|access is off/i);
    });
});
